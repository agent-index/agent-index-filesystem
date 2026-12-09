// Shared sign-in flow (library 2.4.0; technical design part A §2.6, §2.8).
// The loopback tests start real listener processes (test-fixtures/listener-entry.mjs)
// on a free ephemeral port, with a fake adapter implementing the sign-in hooks.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseRedirect, statesMatch, startSignIn, completeSignIn, probeListener, stopListener,
  installKeyFor, MESSAGES, PAGES,
} from './sign-in.js';
import { readPendingAuthAny, updatePendingAuth, writePendingAuth, readIdentity, PENDING_AUTH_MAX_AGE_MS } from './session-state.js';
import { routeToolCall } from './server.js';
import { FakeSignInAdapter, readEvents } from './test-fixtures/fake-signin-adapter.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ENTRY = join(here, 'test-fixtures', 'listener-entry.mjs');
const EXIT_ENTRY = join(here, 'test-fixtures', 'exit-entry.mjs');
const SILENT_ENTRY = join(here, 'test-fixtures', 'silent-entry.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GD = { backend: 'gdrive', service: 'Google Drive', account: 'Google' };
const OD = { backend: 'onedrive', service: 'OneDrive', account: 'Microsoft' };

function freePort() {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function get(port, path) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, agent: false, headers: { Connection: 'close' } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

function post(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', agent: false, headers: { Connection: 'close', ...headers } }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode }));
    });
    req.on('error', reject);
    req.end();
  });
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function waitFor(fn, ms = 5000, step = 50) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) return v;
    await sleep(step);
  }
}

const contexts = [];

async function setup({ style = 'gdrive', cfg = {}, sandboxed = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'signin-'));
  const store = join(root, '.agent-index', 'credentials');
  await mkdir(store, { recursive: true });
  const configPath = join(root, 'agent-index.json');
  await writeFile(configPath, JSON.stringify({
    remote_filesystem: { backend: style, connection: {}, auth: { credential_store: '.agent-index/credentials/' } },
  }));
  await writeFile(join(store, 'fake-config.json'), JSON.stringify({ style, pollMs: 200, ...cfg }));
  process.env.AIFS_CONFIG_PATH = configPath;
  process.env.AIFS_SANDBOXED = sandboxed ? '1' : '0';
  const port = await freePort();
  const ctx = { root, store, configPath, port, adapter: new FakeSignInAdapter({ credentialStore: store, style }) };
  contexts.push(ctx);
  return ctx;
}

const events = (ctx, type) => readEvents(ctx.store).filter((e) => e.type === type);
const record = (ctx) => readPendingAuthAny(ctx.store);
const start = (ctx, extra = {}) => startSignIn({ adapter: ctx.adapter, credentialStore: ctx.store, port: ctx.port, listenerEntry: ENTRY, ...extra });
const complete = (ctx, auth_code, extra = {}) => completeSignIn({ adapter: ctx.adapter, credentialStore: ctx.store, auth_code, ...extra });
const reply = (ctx, qs) => get(ctx.port, `/callback?${qs}`);
const replyUrl = (state, code = 'the-code') => `http://localhost:3939/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}&scope=x`;

afterEach(async () => {
  while (contexts.length) {
    const ctx = contexts.pop();
    for (const e of events(ctx, 'listener-start')) { if (alive(e.pid)) { try { process.kill(e.pid); } catch { /* gone */ } } }
  }
  delete process.env.AIFS_SANDBOXED;
  delete process.env.AIFS_CONFIG_PATH;
});

const refusedWith = (reason, more = () => true) => (e) => e.code === 'AUTH_FAILED' && e.details.reason === reason && more(e.details);

// ─── parsing ──────────────────────────────────────────────────────────

test('parseRedirect: full URL, scheme-less, OneDrive style, query string, bare code, no state, provider error, empty', () => {
  assert.deepEqual(parseRedirect('http://localhost:3939/callback?code=4/0Ab&scope=s&state=S1'), { kind: 'url', code: '4/0Ab', state: 'S1', error: null });
  assert.equal(parseRedirect('  localhost:3939/callback?code=C&state=S  ').kind, 'url');
  assert.equal(parseRedirect('127.0.0.1:3939/callback?code=C&state=S').kind, 'url');
  assert.deepEqual(parseRedirect('http://localhost:3939/?code=C&state=S'), { kind: 'url', code: 'C', state: 'S', error: null });
  assert.deepEqual(parseRedirect('code=C&state=S'), { kind: 'url', code: 'C', state: 'S', error: null });
  assert.equal(parseRedirect('?code=C&state=S').kind, 'url');
  assert.equal(parseRedirect('4/0AbcDEF').kind, 'code_only');
  assert.equal(parseRedirect('http://localhost:3939/callback?code=C').kind, 'code_only');
  assert.deepEqual(parseRedirect('http://localhost:3939/callback?error=access_denied&state=S'), { kind: 'provider_error', code: null, state: 'S', error: 'access_denied' });
  assert.equal(parseRedirect('').kind, 'empty');
  assert.equal(parseRedirect('   ').kind, 'empty');
  assert.equal(parseRedirect(undefined).kind, 'empty');
});

test('statesMatch: equal, different, different length, empty', () => {
  assert.equal(statesMatch('abc', 'abc'), true);
  assert.equal(statesMatch('abc', 'abd'), false);
  assert.equal(statesMatch('abc', 'abcd'), false);
  assert.equal(statesMatch('', ''), false);
  assert.equal(statesMatch(null, 'a'), false);
});

// ─── start, paste flow ────────────────────────────────────────────────

test('start, sandboxed: paste flow, schema-2 record with state and verifier, reuse, force', async () => {
  const ctx = await setup({ sandboxed: true });
  const r1 = await start(ctx);
  assert.equal(r1.status, 'awaiting_code');
  assert.equal(r1.flow, 'paste');
  assert.equal(r1.reused, false);
  assert.equal(r1.member_message, MESSAGES.M8(GD, r1.auth_url));
  const rec = await record(ctx);
  assert.equal(rec.schema, 2);
  assert.equal(rec.status, 'pending');
  assert.equal(rec.flow, 'paste');
  assert.equal(rec.listener, null);
  assert.equal(rec.link, r1.auth_url);
  assert.equal(Object.hasOwn(rec, 'auth_url'), false);
  assert.equal(rec.state.length, 43);
  assert.equal(typeof rec.code_verifier, 'string');
  assert.equal(rec.install_key, installKeyFor(ctx.store));
  const r2 = await start(ctx);
  assert.equal(r2.auth_url, r1.auth_url);
  assert.equal(r2.reused, true);
  assert.equal(r2.member_message, MESSAGES.M10p(GD, r1.auth_url));
  const r3 = await start(ctx, { force: true });
  assert.notEqual(r3.auth_url, r1.auth_url);
  assert.notEqual((await record(ctx)).state, rec.state);
  assert.equal(events(ctx, 'listener-start').length, 0);
});

test('start with listenerEntry null never spawns, even outside a sandbox', async () => {
  const ctx = await setup();
  const r = await start(ctx, { listenerEntry: null });
  assert.equal(r.flow, 'paste');
  assert.equal(r.port_busy, undefined);
  await sleep(200);
  assert.equal(events(ctx, 'listener-start').length, 0);
  assert.equal((await probeListener(ctx.port, {})).status, 'free');
});

test('record shape: 2.3.0 readPendingAuth (kept as a copy) ignores a schema-2 record', async () => {
  const ctx = await setup({ sandboxed: true });
  await start(ctx);
  // 2.3.0's readPendingAuth, session-state.js:41-46
  const readPendingAuth230 = async (store, now = Date.now()) => {
    let p; try { p = JSON.parse(await readFile(join(store, 'pending-auth.json'), 'utf-8')); } catch { p = null; }
    if (!p || typeof p.auth_url !== 'string' || typeof p.created !== 'number') return null;
    if (now - p.created >= 10 * 60 * 1000) return null;
    return p;
  };
  assert.equal(await readPendingAuth230(ctx.store), null);
});

test('pending_not_saved: an unwritable credential folder (gdrive-style and OneDrive-style)', async () => {
  for (const style of ['gdrive', 'onedrive']) {
    const ctx = await setup({ style });
    const blocker = join(ctx.root, 'not-a-folder');
    await writeFile(blocker, 'x');
    const store = join(blocker, 'credentials');
    const adapter = new FakeSignInAdapter({ credentialStore: ctx.store, style });
    let cleared = 0;
    adapter.clearSignInSecrets = async () => { cleared += 1; };
    await assert.rejects(
      () => startSignIn({ adapter, credentialStore: store, port: ctx.port, listenerEntry: ENTRY }),
      refusedWith('pending_not_saved', (d) => d.pending_kept === false
        && d.member_message.startsWith('I couldn\'t start the sign-in because I couldn\'t save it on this computer (')),
    );
    assert.equal(cleared, 1);
    assert.equal((await probeListener(ctx.port, {})).status, 'free');
    assert.equal(events(ctx, 'listener-start').length, 0);
  }
});

// ─── start, loopback ──────────────────────────────────────────────────

test('loopback: listener spawned and ours; second start reused with the same pid; matching reply completes', async () => {
  const ctx = await setup();
  const r1 = await start(ctx);
  assert.equal(r1.status, 'awaiting_callback');
  assert.equal(r1.flow, 'loopback');
  assert.equal(r1.member_message, MESSAGES.M9(GD, r1.auth_url));
  const rec = await record(ctx);
  assert.equal(rec.flow, 'loopback');
  assert.ok(Number.isInteger(rec.listener.pid));
  assert.equal(rec.listener.stop_token.length, 32);
  const probe = await probeListener(ctx.port, { installKey: rec.install_key, state: rec.state });
  assert.equal(probe.status, 'ours');
  assert.equal(probe.info.pid, rec.listener.pid);
  assert.equal(probe.info.expires, rec.created + PENDING_AUTH_MAX_AGE_MS);

  const r2 = await start(ctx);
  assert.equal(r2.reused, true);
  assert.equal(r2.auth_url, r1.auth_url);
  assert.equal(r2.member_message, MESSAGES.M10(GD, r1.auth_url));
  assert.equal((await record(ctx)).listener.pid, rec.listener.pid);

  const page = await reply(ctx, `code=abc&state=${encodeURIComponent(rec.state)}`);
  assert.equal(page.body, PAGES.P1());
  const ex = events(ctx, 'exchange');
  assert.equal(ex.length, 1);
  assert.equal(ex[0].code, 'abc');
  assert.equal(ex[0].code_verifier, rec.code_verifier);
  assert.equal(ex[0].pid, rec.listener.pid);
  assert.equal((await record(ctx)).status, 'completed');
  assert.equal(await readIdentity(ctx.store), 'member.three@example.com');
  assert.equal(events(ctx, 'clear').length, 1);
  assert.ok(await waitFor(async () => !alive(rec.listener.pid), 5000), 'listener exits');

  const done = await complete(ctx, '');
  assert.equal(done.status, 'authenticated');
  assert.equal(done.member_message, MESSAGES.M15(GD, 'member.three@example.com'));
  assert.equal(await record(ctx), null);
  assert.equal(events(ctx, 'exchange').length, 1);
  // a following non-forced start makes a fresh sign-in
  await start(ctx);
  assert.deepEqual(events(ctx, 'create').map((e) => e.fresh), [true, true]);
  assert.ok(existsSync(join(ctx.root, '.agent-index', 'auth-listener.log')));
  const log = await readFile(join(ctx.root, '.agent-index', 'auth-listener.log'), 'utf-8');
  assert.equal(log.includes(rec.state), false);
  assert.equal(log.includes('abc'), false);
});

test('listener: foreign reply gets P2 and nothing is used; error reply marks failed (P3); complete resets it; then a code completes', async () => {
  const ctx = await setup();
  await start(ctx);
  const rec = await record(ctx);
  const foreign = await reply(ctx, 'code=zzz&state=someone-elses-state');
  assert.equal(foreign.body, PAGES.P2());
  assert.ok(foreign.body.includes('This sign-in reply was for a different sign-in attempt. If you started this sign-in in another agent session, copy this page&#39;s address and paste it there.'));
  assert.equal(events(ctx, 'exchange').length, 0);
  assert.equal((await probeListener(ctx.port, { installKey: rec.install_key, state: rec.state })).status, 'ours');

  const err = await reply(ctx, `error=access_denied&state=${encodeURIComponent(rec.state)}`);
  assert.equal(err.body, PAGES.P3(GD, 'access_denied'));
  assert.equal((await record(ctx)).status, 'failed');
  await assert.rejects(() => complete(ctx, ''), refusedWith('provider_error', (d) => d.pending_kept === true
    && d.member_message === MESSAGES.M16(GD, rec.link, 'access_denied')));
  assert.equal((await record(ctx)).status, 'pending');
  assert.equal((await probeListener(ctx.port, { installKey: rec.install_key, state: rec.state })).status, 'ours');

  const ok = await reply(ctx, `code=good&state=${encodeURIComponent(rec.state)}`);
  assert.equal(ok.body, PAGES.P1());
  assert.equal(events(ctx, 'exchange').length, 1);
});

test('listener killed between starts: the second start restarts it for the same link, keeping the deadline', async () => {
  const ctx = await setup();
  const r1 = await start(ctx);
  const rec = await record(ctx);
  process.kill(rec.listener.pid);
  await waitFor(async () => (await probeListener(ctx.port, {})).status === 'free');
  const r2 = await start(ctx);
  assert.equal(r2.reused, true);
  assert.equal(r2.flow, 'loopback');
  assert.equal(r2.auth_url, r1.auth_url);
  const rec2 = await record(ctx);
  assert.notEqual(rec2.listener.pid, rec.listener.pid);
  assert.equal(rec2.state, rec.state);
  const probe = await probeListener(ctx.port, { installKey: rec2.install_key, state: rec2.state });
  assert.equal(probe.status, 'ours');
  assert.equal(probe.info.expires, rec.created + PENDING_AUTH_MAX_AGE_MS);
});

test('force: the old listener is stopped through /aifs-listener-stop and a new sign-in starts', async () => {
  const ctx = await setup();
  const r1 = await start(ctx);
  const rec = await record(ctx);
  const r2 = await start(ctx, { force: true });
  assert.notEqual(r2.auth_url, r1.auth_url);
  assert.equal(r2.flow, 'loopback');
  assert.equal(r2.port_busy, undefined);
  assert.ok(await waitFor(async () => !alive(rec.listener.pid), 3000), 'old listener gone');
  const exits = events(ctx, 'listener-exit').filter((e) => e.pid === rec.listener.pid);
  assert.equal(exits[0]?.reason, 'stop request');
  // the old link's reply is now refused with the new link shown (A1)
  await assert.rejects(() => complete(ctx, replyUrl(rec.state)), refusedWith('state_mismatch', (d) => d.pending_kept === true && d.auth_url === r2.auth_url));
});

test('start after a failed record: old listener stopped, new one spawned, no port_busy', async () => {
  const ctx = await setup();
  await start(ctx);
  const rec = await record(ctx);
  await reply(ctx, `error=access_denied&state=${encodeURIComponent(rec.state)}`);
  const r2 = await start(ctx);
  assert.equal(r2.reused, false);
  assert.equal(r2.flow, 'loopback');
  assert.equal(r2.port_busy, undefined);
  assert.ok(await waitFor(async () => !alive(rec.listener.pid), 3000));
});

test('OneDrive-style secrets that no longer match the record: start stops the listener and makes a fresh sign-in', async () => {
  const ctx = await setup({ style: 'onedrive' });
  await start(ctx);
  const rec = await record(ctx);
  assert.equal(Object.hasOwn(rec, 'code_verifier'), false);
  await writeFile(join(ctx.store, 'fake-od-secrets.json'), JSON.stringify({ code_verifier: 'v', state: 'another-state' }));
  // complete with a whole address: secrets null -> state_mismatch, nothing waiting
  await assert.rejects(() => complete(ctx, replyUrl(rec.state)), refusedWith('state_mismatch', (d) => d.pending_kept === false
    && d.member_message === MESSAGES.M13b(OD)));
  const r2 = await start(ctx);
  assert.equal(r2.reused, false);
  assert.equal(r2.port_busy, undefined);
  assert.equal(r2.flow, 'loopback');
  assert.ok(await waitFor(async () => !alive(rec.listener.pid), 3000));
  assert.deepEqual(events(ctx, 'create').map((e) => e.fresh), [true, true]);
});

test('port held by another program: paste flow with port_busy (M12), nothing spawned', async () => {
  const ctx = await setup();
  const other = createServer((req, res) => { res.writeHead(200); res.end('hello'); });
  await new Promise((r) => other.listen(ctx.port, '127.0.0.1', r));
  try {
    const r = await start(ctx);
    assert.equal(r.status, 'awaiting_code');
    assert.equal(r.flow, 'paste');
    assert.equal(r.port_busy, true);
    assert.equal(r.member_message, MESSAGES.M12(GD, r.auth_url));
    assert.equal((await record(ctx)).listener, null);
    const again = await start(ctx);
    assert.equal(again.reused, true);
    assert.equal(again.member_message, MESSAGES.M10p(GD, r.auth_url));
    await sleep(200);
    assert.equal(events(ctx, 'listener-start').length, 0);
  } finally {
    await new Promise((r) => other.close(r));
  }
});

test('probe: another install\'s listener is held, never ours', async () => {
  const ctx = await setup();
  await start(ctx);
  const rec = await record(ctx);
  assert.equal((await probeListener(ctx.port, { installKey: '0000000000000000', state: rec.state })).status, 'held');
  assert.equal((await probeListener(ctx.port, { installKey: rec.install_key, state: 'other' })).status, 'held');
});

test('spawn failure: an entry that exits at once gives the paste flow, no port_busy, no listener', async () => {
  const ctx = await setup();
  const t0 = Date.now();
  const r = await start(ctx, { listenerEntry: EXIT_ENTRY });
  assert.equal(r.flow, 'paste');
  assert.equal(r.status, 'awaiting_code');
  assert.equal(r.port_busy, undefined);
  assert.match(r.message, /listener couldn't start/);
  assert.equal(r.member_message, MESSAGES.M8(GD, r.auth_url));
  assert.equal((await record(ctx)).listener, null);
  assert.ok(Date.now() - t0 < 3500);
});

test('listener: stop with a wrong token is 403; status reports the pid; stopListener never kills a pid the listener did not report', async () => {
  const ctx = await setup();
  await start(ctx);
  const rec = await record(ctx);
  assert.equal((await post(ctx.port, '/aifs-listener-stop', { 'X-Aifs-Stop': 'wrong' })).status, 403);
  assert.equal((await post(ctx.port, '/aifs-listener-stop')).status, 403);
  const st = JSON.parse((await get(ctx.port, '/aifs-listener-status')).body);
  assert.equal(st.listener, 'aifs-signin');
  assert.equal(st.pid, rec.listener.pid);
  assert.equal(st.install_key, rec.install_key);
  assert.equal(Object.hasOwn(st, 'state'), false);
  assert.equal((await get(ctx.port, '/favicon.ico')).status, 404);
  // a record naming another pid and a wrong token: not stopped, not killed
  const stopped = await stopListener({ ...rec, listener: { ...rec.listener, pid: rec.listener.pid + 100000, stop_token: 'wrong' } }, { installKey: rec.install_key });
  assert.equal(stopped, false);
  assert.ok(alive(rec.listener.pid));
  // the right token stops it
  assert.equal(await stopListener(rec, { installKey: rec.install_key }), true);
});

test('listener lifetime: exits when the record is cleared, and at the 10-minute deadline', async () => {
  const ctx = await setup();
  await start(ctx);
  const rec = await record(ctx);
  await writeFile(join(ctx.store, 'pending-auth.json'), JSON.stringify({ created: 0 }));
  assert.ok(await waitFor(async () => !alive(rec.listener.pid), 3000), 'exits after the record is cleared');

  const ctx2 = await setup();
  const created = Date.now() - (PENDING_AUTH_MAX_AGE_MS - 1500);
  const r = await start(ctx2, { now: created });
  assert.equal(r.flow, 'loopback');
  const rec2 = await record(ctx2);
  assert.equal(rec2.created, created);
  assert.ok(alive(rec2.listener.pid));
  assert.ok(await waitFor(async () => !alive(rec2.listener.pid), 5000), 'exits at the deadline');
  assert.ok(Date.now() >= created + PENDING_AUTH_MAX_AGE_MS);
  // ...and within ~2 s of it (poll interval 200 ms in the fake config, plus slack)
  assert.ok(Date.now() <= created + PENDING_AUTH_MAX_AGE_MS + 200 + 2000, 'exits within ~2 s of the deadline');
  assert.equal(events(ctx2, 'listener-exit')[0]?.reason, 'deadline');
});

test('listener with HTTPS_PROXY set: the proxy dispatcher is in place before the exchange', async () => {
  const ctx = await setup();
  process.env.HTTPS_PROXY = 'http://127.0.0.1:9';
  try {
    await start(ctx);
  } finally {
    delete process.env.HTTPS_PROXY;
  }
  const rec = await record(ctx);
  await reply(ctx, `code=abc&state=${encodeURIComponent(rec.state)}`);
  assert.equal(events(ctx, 'exchange')[0].dispatcher, 'EnvHttpProxyAgent');
});

// ─── complete ─────────────────────────────────────────────────────────

test('complete: a bare code with nothing waiting is refused without "still waiting"', async () => {
  const ctx = await setup({ sandboxed: true });
  await assert.rejects(() => complete(ctx, '4/0AbcDEF'), refusedWith('whole_url_required', (d) => d.pending_kept === false
    && d.retryable === true && d.member_message === MESSAGES.M14short(GD) && !/still waiting/.test(d.member_message)));
});

test('complete: a bare code after a listener-completed record (any age) is authenticated, with no new sign-in', async () => {
  const ctx = await setup({ sandboxed: true });
  await writePendingAuth(ctx.store, { schema: 2, status: 'completed', created: 1, state: 'S', link: 'https://x', user_identity: 'a@b.c' });
  const r = await complete(ctx, '4/0AbcDEF');
  assert.equal(r.status, 'authenticated');
  assert.equal(r.user_identity, 'a@b.c');
  assert.equal(await record(ctx), null);
  assert.equal(events(ctx, 'create').length, 0);
  assert.equal(events(ctx, 'exchange').length, 0);
});

test('complete: bare code refused and the record kept; mismatched state refused and kept; then the whole address completes', async () => {
  const ctx = await setup({ sandboxed: true });
  const s = await start(ctx);
  const rec = await record(ctx);
  await assert.rejects(() => complete(ctx, '4/0AbcDEF'), refusedWith('whole_url_required', (d) => d.pending_kept === true
    && d.auth_url === s.auth_url && d.member_message === MESSAGES.M14(GD)));
  assert.deepEqual(await record(ctx), rec);
  await assert.rejects(() => complete(ctx, replyUrl('stale-state')), refusedWith('state_mismatch', (d) => d.pending_kept === true
    && d.auth_url === s.auth_url && d.member_message === MESSAGES.M13a(GD, s.auth_url, 'paste')));
  assert.deepEqual(await record(ctx), rec);
  assert.equal(events(ctx, 'exchange').length, 0);
  const t0 = Date.now();
  const done = await complete(ctx, replyUrl(rec.state, 'real-code'));
  assert.ok(Date.now() - t0 < 2000, 'exchange inside the non-re-entrant lock does not wait');
  assert.equal(done.status, 'authenticated');
  assert.equal(done.member_message, MESSAGES.M15(GD, 'member.three@example.com'));
  const ex = events(ctx, 'exchange');
  assert.equal(ex.length, 1);
  assert.equal(ex[0].code, 'real-code');
  assert.equal(ex[0].code_verifier, rec.code_verifier);
  assert.equal(await readIdentity(ctx.store), 'member.three@example.com');
  assert.equal(await record(ctx), null);
});

test('complete: mismatched state with nothing waiting; a URL matching a completed record; code_missing; no_pending_sign_in', async () => {
  const ctx = await setup({ sandboxed: true });
  await assert.rejects(() => complete(ctx, replyUrl('x')), refusedWith('state_mismatch', (d) => d.pending_kept === false && !d.auth_url));
  await assert.rejects(() => complete(ctx, ''), refusedWith('no_pending_sign_in', (d) => d.pending_kept === false
    && d.member_message === MESSAGES.M21(GD)));
  const s = await start(ctx);
  await assert.rejects(() => complete(ctx, ''), refusedWith('code_missing', (d) => d.pending_kept === true
    && d.member_message === MESSAGES.M20(GD, s.auth_url)));
  const rec = await record(ctx);
  await updatePendingAuth(ctx.store, { status: 'completed', user_identity: 'x@y.z' });
  const r = await complete(ctx, replyUrl(rec.state));
  assert.equal(r.status, 'authenticated');
  assert.equal(r.user_identity, 'x@y.z');
  assert.equal(events(ctx, 'exchange').length, 0);
});

test('complete: a pasted provider error for the live sign-in keeps it pending', async () => {
  const ctx = await setup({ sandboxed: true });
  const s = await start(ctx);
  const rec = await record(ctx);
  await assert.rejects(() => complete(ctx, `http://localhost:3939/callback?error=access_denied&state=${rec.state}`),
    refusedWith('provider_error', (d) => d.pending_kept === true && d.member_message === MESSAGES.M16(GD, s.auth_url, 'access_denied')));
  assert.equal((await record(ctx)).status, 'pending');
});

test('complete: an exchange error keeps the record pending and adds M17', async () => {
  const ctx = await setup({ sandboxed: true, cfg: { exchangeFail: 'retryable' } });
  const s = await start(ctx);
  const rec = await record(ctx);
  await assert.rejects(() => complete(ctx, replyUrl(rec.state)), (e) => e.code === 'AUTH_FAILED' && e.details.retryable === true
    && e.details.pending_kept === true && e.details.member_message === MESSAGES.M17(GD, s.auth_url));
  assert.equal((await record(ctx)).status, 'pending');
  assert.equal((await start(ctx)).auth_url, s.auth_url);
});

test('complete with nothing pasted on a loopback sign-in: waits for the listener, or reports awaiting_callback', async () => {
  const ctx = await setup();
  const s = await start(ctx);
  const rec = await record(ctx);
  const t0 = Date.now();
  const waited = await complete(ctx, '', { waitMs: 300 });
  assert.ok(Date.now() - t0 >= 250);
  assert.equal(waited.status, 'awaiting_callback');
  assert.equal(waited.waited, true);
  assert.equal(waited.member_message, MESSAGES.M11(GD, s.auth_url));
  setTimeout(() => { reply(ctx, `code=abc&state=${encodeURIComponent(rec.state)}`).catch(() => {}); }, 1000);
  const done = await complete(ctx, '', { waitMs: 8000 });
  assert.equal(done.status, 'authenticated');
  assert.equal(events(ctx, 'exchange').length, 1);
});

test('paste and listener racing on one reply, both orders: exactly one exchange and one secrets clear', async () => {
  // (a) the paste takes the lock first
  const a = await setup({ cfg: { exchangeDelayMs: 800 } });
  await start(a);
  const recA = await record(a);
  const pasteA = complete(a, replyUrl(recA.state));
  await waitFor(async () => events(a, 'exchange').length === 1, 3000, 10);
  const browserA = await reply(a, `code=the-code&state=${encodeURIComponent(recA.state)}`);
  assert.equal((await pasteA).status, 'authenticated');
  assert.equal(browserA.body, PAGES.P1());
  assert.equal(events(a, 'exchange').length, 1);
  assert.equal(events(a, 'clear').length, 1);

  // (b) the listener takes the lock first
  const b = await setup({ cfg: { exchangeDelayMs: 800 } });
  await start(b);
  const recB = await record(b);
  const browserB = reply(b, `code=the-code&state=${encodeURIComponent(recB.state)}`);
  await waitFor(async () => events(b, 'exchange').length === 1, 3000, 10);
  const pasteB = await complete(b, replyUrl(recB.state));
  assert.equal(pasteB.status, 'authenticated');
  assert.equal((await browserB).body, PAGES.P1());
  assert.equal(events(b, 'exchange').length, 1);
  assert.equal(events(b, 'clear').length, 1);
});

test('listener: two code replies at once with a re-entrant adapter lock -> handled one at a time, one exchange (review round 2, item 3)', async () => {
  const ctx = await setup({ cfg: { exchangeDelayMs: 600, reentrantLock: true } });
  await start(ctx);
  const rec = await record(ctx);
  const qs = `code=the-code&state=${encodeURIComponent(rec.state)}`;
  const [first, second] = await Promise.all([reply(ctx, qs), reply(ctx, qs)]);
  assert.equal(first.body, PAGES.P1());
  assert.equal(second.body, PAGES.P1());
  assert.equal(events(ctx, 'exchange').length, 1);
  assert.equal(events(ctx, 'clear').length, 1);
  assert.equal((await record(ctx)).status, 'completed');
});

// ─── MCP entry ────────────────────────────────────────────────────────

test('MCP entry: aifs_authenticate goes through startSignIn / completeSignIn, always paste', async () => {
  const ctx = await setup();
  const config = { auth: { credentialStore: ctx.store } };
  const s = await routeToolCall(ctx.adapter, 'aifs_authenticate', { action: 'start' }, config);
  assert.equal(s.flow, 'paste');
  assert.equal(s.status, 'awaiting_code');
  await sleep(200);
  assert.equal(events(ctx, 'listener-start').length, 0);
  await assert.rejects(() => routeToolCall(ctx.adapter, 'aifs_authenticate', { auth_code: '4/0Ab' }, config),
    refusedWith('whole_url_required'));
  const rec = await record(ctx);
  const done = await routeToolCall(ctx.adapter, 'aifs_authenticate', { action: 'complete', auth_code: replyUrl(rec.state) }, config);
  assert.equal(done.status, 'authenticated');
});

// --- review round 1 additions ---

test('no answer within 3 s: a child that never binds is killed; paste flow, no port_busy, no listener', async () => {
  const ctx = await setup();
  const t0 = Date.now();
  const r = await start(ctx, { listenerEntry: SILENT_ENTRY });
  const elapsed = Date.now() - t0;
  assert.equal(r.flow, 'paste');
  assert.equal(r.status, 'awaiting_code');
  assert.equal(r.port_busy, undefined);
  assert.match(r.message, /listener couldn't start/);
  assert.equal(r.member_message, MESSAGES.M8(GD, r.auth_url));
  assert.equal((await record(ctx)).listener, null);
  assert.ok(elapsed >= 2800 && elapsed < 6000, `waited about 3 s (${elapsed} ms)`);
  const pidFile = join(ctx.root, 'silent.pid');
  assert.ok(await waitFor(async () => existsSync(pidFile), 2000), 'child started');
  const pid = Number(await readFile(pidFile, 'utf-8'));
  assert.ok(await waitFor(async () => !alive(pid), 3000), 'silent child killed');
});

test('OneDrive-style: after the listener completes, the secrets are gone and the next start is fresh', async () => {
  const ctx = await setup({ style: 'onedrive' });
  await start(ctx);
  const rec = await record(ctx);
  assert.ok(existsSync(join(ctx.store, 'fake-od-secrets.json')), 'OneDrive keeps its own secrets file');
  const page = await reply(ctx, `code=abc&state=${encodeURIComponent(rec.state)}`);
  assert.equal(page.body, PAGES.P1());
  assert.ok(await waitFor(async () => (await record(ctx))?.status === 'completed' || (await record(ctx)) === null, 3000));
  assert.equal(existsSync(join(ctx.store, 'fake-od-secrets.json')), false, 'secrets cleared after the listener completes');
  assert.ok(await waitFor(async () => !alive(rec.listener.pid), 5000));
  await complete(ctx, '');
  const r2 = await start(ctx);
  assert.equal(r2.reused, false);
  assert.deepEqual(events(ctx, 'create').map((e) => e.fresh), [true, true]);
  assert.notEqual((await record(ctx)).state, rec.state);
});

test('reused sign-in whose port is now held by another program: paste flow with port_busy and M12', async () => {
  const ctx = await setup();
  const r1 = await start(ctx);
  const rec = await record(ctx);
  assert.equal(r1.flow, 'loopback');
  assert.equal(await stopListener(rec, { installKey: rec.install_key }), true);
  assert.ok(await waitFor(async () => !alive(rec.listener.pid), 3000));
  const other = createServer((req, res) => { res.writeHead(200); res.end('hello'); });
  await new Promise((r) => other.listen(ctx.port, '127.0.0.1', r));
  try {
    const r2 = await start(ctx);
    assert.equal(r2.reused, true);
    assert.equal(r2.auth_url, r1.auth_url);
    assert.equal(r2.flow, 'paste');
    assert.equal(r2.port_busy, true);
    assert.equal(r2.member_message, MESSAGES.M12(GD, r1.auth_url));
  } finally {
    await new Promise((r) => other.close(r));
  }
});

test('no-paste sign-in waiting: an address from another attempt is refused with M13a (loopback wording)', async () => {
  const ctx = await setup();
  await start(ctx);
  const rec = await record(ctx);
  assert.equal(rec.flow, 'loopback');
  await assert.rejects(() => complete(ctx, replyUrl('an-earlier-state')), refusedWith('state_mismatch', (d) => d.pending_kept === true
    && d.member_message === MESSAGES.M13a(GD, rec.link, 'loopback')));
  assert.ok(MESSAGES.M13a(GD, rec.link, 'loopback').includes('I\'ll pick it up when you finish'));
  assert.equal((await record(ctx)).state, rec.state);
});

test('listener: a matching error reply does not overwrite a record that was replaced or completed meanwhile', async () => {
  const ctx = await setup();
  await start(ctx);
  const rec = await record(ctx);
  // the record was completed by a paste a moment earlier
  await updatePendingAuth(ctx.store, { status: 'completed', user_identity: 'member.three@example.com' });
  const page = await reply(ctx, `error=access_denied&state=${encodeURIComponent(rec.state)}`);
  assert.equal(page.body, PAGES.P2());
  assert.equal((await record(ctx)).status, 'completed');
});

test('updatePendingAuth with expect: a stale writer never overwrites a different or finished record', async () => {
  const ctx = await setup();
  await writePendingAuth(ctx.store, { schema: 2, status: 'pending', state: 'A', link: 'x', flow: 'paste' });
  assert.equal(await updatePendingAuth(ctx.store, { status: 'failed' }, { state: 'B', status: 'pending' }), null);
  assert.equal((await record(ctx)).status, 'pending');
  assert.equal(await updatePendingAuth(ctx.store, { status: 'failed' }, { state: 'A', status: 'failed' }), null);
  assert.equal((await updatePendingAuth(ctx.store, { status: 'failed' }, { state: 'A', status: 'pending' })).status, 'failed');
});

