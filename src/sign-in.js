/**
 * Sign-in flow shared by both adapters (shared library 2.4.0; core 4.3.0
 * technical design part A §2.6).
 *
 * One implementation of PKCE / `state` handling, the whole-address rule, the
 * one-port rules and the local sign-in listener. What differs between Google
 * and Microsoft comes through the adapter hooks (SPEC.md § "Backend Adapter
 * Contract"):
 *
 *   signInProvider                  { backend, service, account }
 *   createSignIn({ fresh, state })  -> { auth_url, state, code_verifier? }
 *   signInSecrets(record)           -> { state, code_verifier } | null
 *   exchangeCode({ code, code_verifier }) -> { user_identity }   (called with the lock held)
 *   clearSignInSecrets()
 *   withCredentialLock(fn)          -> fn()'s result
 *
 * The pending sign-in lives in `{credential_store}/pending-auth.json`
 * (schema 2, session-state.js). The listener is the adapter's own executor
 * started with `--aifs-auth-listener`; it reads the record from the
 * credential folder, so no secret is ever passed on a command line or in the
 * environment.
 */
import { createServer, request as httpRequest } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { resolve, dirname, join } from 'node:path';
import { writeFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { AifsError, AuthFailedError } from './errors.js';
import { statesMatch } from './states-match.js';
import { isSandboxedEnv, initEnvironment } from './env.js';
import {
  readPendingAuth,
  readPendingAuthAny,
  writePendingAuthResult,
  updatePendingAuth,
  clearPendingAuth,
  writeIdentity,
  PENDING_AUTH_MAX_AGE_MS,
  PENDING_AUTH_SCHEMA,
} from './session-state.js';

/** Both registered apps redirect to localhost:3939 (gdrive /callback, onedrive /). */
export const AUTH_PORT = 3939;
export const LISTENER_FLAG = '--aifs-auth-listener';
const LISTENER_NAME = 'aifs-signin';
const STATUS_PATH = '/aifs-listener-status';
const STOP_PATH = '/aifs-listener-stop';
const STOP_HEADER = 'x-aifs-stop';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── Small helpers ────────────────────────────────────────────────────

/** 32 random bytes, base64url (43 characters). */
export function newState() {
  return randomBytes(32).toString('base64url');
}

/** 24 random bytes, base64url (32 characters). */
function newStopToken() {
  return randomBytes(24).toString('base64url');
}

/** 16 hex characters of sha256(resolved credential_store path). */
export function installKeyFor(credentialStore) {
  return createHash('sha256').update(resolve(String(credentialStore))).digest('hex').slice(0, 16);
}

/** 16 hex characters of sha256(state): identifies a sign-in without exposing it. */
export function stateDigest(state) {
  return createHash('sha256').update(String(state ?? '')).digest('hex').slice(0, 16);
}

/** Both non-empty strings of equal length, compared in constant time (in states-match.js, light to import). */
export { statesMatch };

/**
 * What was pasted: { kind, code, state, error }.
 *   kind 'empty' | 'url' (code and state) | 'provider_error' (error and state) | 'code_only'
 * A bare code, and an address with a code but no state, are 'code_only'.
 */
export function parseRedirect(input) {
  const none = { code: null, state: null, error: null };
  if (typeof input !== 'string' || !input.trim()) return { kind: 'empty', ...none };
  let s = input.trim();
  // Browsers hide the scheme in the address bar.
  if (/^(localhost|127\.0\.0\.1)([:/?]|$)/i.test(s)) s = `http://${s}`;
  let params = null;
  if (/^https?:\/\//i.test(s)) {
    try { params = new URL(s).searchParams; } catch { params = null; }
  }
  if (!params && /[?&=]/.test(s) && !/\s/.test(s)) {
    const q = s.includes('?') ? s.slice(s.indexOf('?') + 1) : s;
    try { params = new URLSearchParams(q.split('#')[0]); } catch { params = null; }
  }
  const code = params?.get('code') || null;
  const state = params?.get('state') || null;
  const error = params?.get('error') || null;
  if (code && state) return { kind: 'url', code, state, error };
  if (error && state) return { kind: 'provider_error', code, state, error };
  return { kind: 'code_only', code, state, error };
}

function providerOf(adapter) {
  const p = adapter?.signInProvider || {};
  return {
    backend: p.backend || 'unknown',
    service: p.service || 'your file storage',
    account: p.account || 'your',
  };
}

/** The first sentence of a detail text, at most 120 characters. */
function firstSentence(text) {
  const s = String(text ?? '').trim();
  const m = s.match(/^.*?[.!?](\s|$)/);
  const one = (m ? m[0] : s).trim();
  return one.length > 120 ? `${one.slice(0, 117)}...` : one;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

/** The listener's minimal browser page (all text escaped). */
function page(title, body) {
  return '<!doctype html><html><head><meta charset="utf-8"><title>' + escapeHtml(title) + '</title></head>'
    + '<body style="font-family: system-ui; max-width: 500px; margin: 80px auto; text-align: center;">\n'
    + `<h2>${escapeHtml(title)}</h2>\n<p>${escapeHtml(body)}</p>\n</body></html>`;
}

// ─── Wording (part A §5) ──────────────────────────────────────────────

const PASTE_HOW = 'copy the whole address from your browser\'s address bar and paste it here';

export const MESSAGES = Object.freeze({
  M8: (p, url) => `Open this link and sign in with your ${p.account} account: ${url}. Afterwards your browser opens a \`localhost\` page that won't load; that's expected. Copy the whole address from your browser's address bar (it starts with \`http://localhost:3939/\`) and paste it here.`,
  M9: (p, url) => `Open this link and sign in: ${url}. I'll pick up the sign-in as soon as you finish; there's no need to paste anything back.`,
  M10: (p, url) => `A sign-in is already waiting for you; this is the same link: ${url}. Open it and sign in; I'll pick it up when you finish, no need to paste anything back. (To start over with a different account, ask me to start a fresh sign-in.)`,
  M10p: (p, url) => `A sign-in is already waiting for you; this is the same link: ${url}. Open it, sign in, then ${PASTE_HOW}. (To start over with a different account, ask me to start a fresh sign-in.)`,
  M11: (p, url) => `I haven't received your sign-in yet. If you've finished signing in, copy the whole address from your browser's address bar (it starts with \`http://localhost:3939/\`) and paste it here; otherwise open the link and sign in: ${url}.`,
  M12: (p, url) => `Another sign-in is already waiting on this computer (perhaps for another org), so I can't pick this one up automatically. Open this link and sign in: ${url}. When you've signed in, copy the whole address from the page the browser opens (whatever that page shows, even an error or a note about another sign-in) and paste it here.`,
  M13a: (p, url, flow) => `That sign-in address doesn't match the sign-in I started (it's from an earlier attempt or another computer), so I didn't use it. Your sign-in is still waiting: open this link, sign in, and then ${flow === 'loopback' ? 'I\'ll pick it up when you finish' : PASTE_HOW}. ${url}`,
  M13b: () => 'That sign-in address doesn\'t match a sign-in in progress here (it\'s from an earlier attempt, one that expired, or another computer), so I didn\'t use it.',
  M14: () => 'That looks like just the sign-in code. I need the whole address from your browser\'s address bar (it starts with `http://localhost:3939/`), because it also carries a check that this is the sign-in I started. Please copy the full address and paste it here; your sign-in is still waiting, no need to start again.',
  M14short: () => 'That looks like just the sign-in code. I need the whole address from your browser\'s address bar (it starts with `http://localhost:3939/`), because it also carries a check that this is the sign-in I started.',
  M15: (p, email) => `You're signed in to ${p.service} as ${email}.`,
  M16: (p, url, error) => `${p.account} didn't complete the sign-in (${error}). Your sign-in link still works: open it and try again: ${url}`,
  M17: (p, url) => `That sign-in code had expired or was already used. Open the same link again, sign in, and paste the new address: ${url}`,
  M18: (p, detail) => `I couldn't start the sign-in because I couldn't save it on this computer (${detail}). Check the agent-index folder isn't read-only or full, then ask me to try again.`,
  M20: (p, url) => `I don't have a sign-in address to check yet. When you've signed in, copy the whole address from your browser's address bar (it starts with \`http://localhost:3939/\`) and paste it here. Your sign-in is still waiting: ${url}`,
  M21: () => 'There\'s no sign-in in progress on this computer (it may have expired after 10 minutes), so I\'ll start a new one.',
});

export const PAGES = Object.freeze({
  P1: () => page('Signed in', 'agent-index has saved your sign-in on this computer. You can close this tab and go back to your agent session.'),
  P2: () => page('Different sign-in', 'This sign-in reply was for a different sign-in attempt. If you started this sign-in in another agent session, copy this page\'s address and paste it there.'),
  P3: (p, error) => page('Sign-in didn\'t complete', `${p.account} returned: ${error}. Go back to your agent session; the same sign-in link still works.`),
  P4: (message) => page('Sign-in didn\'t complete', `${String(message).replace(/[.\s]+$/, '')}. Go back to your agent session; it can give you the link again.`),
});

const AGENT = Object.freeze({
  paste: 'Show member_message. When the member pastes, call aifs_authenticate with action:"complete" and auth_code set to exactly what they pasted. Do not call start again.',
  loopback: 'Show member_message. When the member says they\'ve signed in, call action:"complete" with no auth_code (it waits up to 20 s). If they paste an address instead, pass it as auth_code.',
  kept: 'Show member_message. The sign-in is still waiting (pending_kept: true): do not call start; wait for the member to paste again.',
  notKept: 'Show member_message. Nothing is waiting (pending_kept: false): call start without force and show its link.',
});

function refusal(reason, message, { pendingKept, authUrl, retryable, memberMessage, extra } = {}) {
  return new AuthFailedError(message, {
    reason,
    pending_kept: !!pendingKept,
    ...(pendingKept && authUrl ? { auth_url: authUrl } : {}),
    ...(retryable !== undefined ? { retryable } : {}),
    ...(memberMessage ? { member_message: memberMessage } : {}),
    ...(extra || {}),
  });
}

// ─── Talking to a listener over the local port ────────────────────────

function httpCall({ port, method = 'GET', path, headers = {}, timeoutMs = 500 }) {
  return new Promise((done) => {
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; done(v); } };
    let req;
    try {
      req = httpRequest({
        host: '127.0.0.1', port, method, path, agent: false,
        headers: { Connection: 'close', ...headers },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => finish({ ok: true, status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', (error) => finish({ ok: false, error }));
      });
    } catch (error) {
      finish({ ok: false, error });
      return;
    }
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('probe timed out'), { code: 'PROBE_TIMEOUT' })));
    req.on('error', (error) => finish({ ok: false, error }));
    req.end();
  });
}

/**
 * Probe the sign-in port (500 ms timeout).
 *   free  nothing listens (connection refused)
 *   ours  our listener (same install_key) serving this sign-in (same state digest)
 *   held  anything else that answers or accepts: another install's listener,
 *         gdrive 2.12.0's in-process server, an unrelated program
 * Returns { status, info } where info is the listener's status JSON when it gave one.
 */
export async function probeListener(port, { installKey, state } = {}) {
  const r = await httpCall({ port, path: STATUS_PATH });
  if (!r.ok) {
    return { status: r.error?.code === 'ECONNREFUSED' ? 'free' : 'held', info: null };
  }
  let info = null;
  try { info = JSON.parse(r.body); } catch { info = null; }
  if (r.status === 200 && info && info.listener === LISTENER_NAME && info.install_key === installKey
      && state && info.state_digest === stateDigest(state)) {
    return { status: 'ours', info };
  }
  return { status: 'held', info };
}

async function waitForProbe(port, opts, want, waitMs, stepMs = 100, abort = () => false) {
  const until = Date.now() + waitMs;
  let last = await probeListener(port, opts);
  while (last.status !== want && Date.now() < until && !abort()) {
    await sleep(stepMs);
    last = await probeListener(port, opts);
  }
  return last;
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/**
 * Stop the listener a record names: POST the stop request with its token, wait
 * up to 2 s for the port to be free; if our install's listener still holds it,
 * kill it only when its own status reports the record's pid and that process is
 * alive; wait up to 2 s again. Returns true when the port is free.
 */
export async function stopListener(record, { credentialStore, installKey } = {}) {
  const l = record?.listener;
  if (!l) return true;
  const port = l.port ?? AUTH_PORT;
  const key = installKey ?? record.install_key ?? (credentialStore ? installKeyFor(credentialStore) : null);
  if (l.stop_token) {
    await httpCall({ port, method: 'POST', path: STOP_PATH, headers: { 'X-Aifs-Stop': l.stop_token } });
  }
  let p = await waitForProbe(port, { installKey: key }, 'free', 2000);
  if (p.status === 'free') return true;
  const info = p.info;
  if (info && info.listener === LISTENER_NAME && info.install_key === key
      && Number.isInteger(l.pid) && info.pid === l.pid && processAlive(l.pid)) {
    try { process.kill(l.pid); } catch { /* already gone */ }
    p = await waitForProbe(port, { installKey: key }, 'free', 2000);
  }
  return p.status === 'free';
}

/**
 * Start the listener: the adapter's executor (`listenerEntry`) with
 * --aifs-auth-listener, detached, no stdio, no secret on the command line.
 * Returns the child process (or null when spawn itself failed).
 */
function spawnListener(listenerEntry) {
  const env = { ...process.env };
  if (env.AIFS_CONFIG_PATH) env.AIFS_CONFIG_PATH = resolve(env.AIFS_CONFIG_PATH);
  try {
    const child = spawn(process.execPath, ['--no-deprecation', '--no-warnings', listenerEntry, LISTENER_FLAG], {
      detached: true, stdio: 'ignore', windowsHide: true, env,
    });
    child.on('error', () => { child._aifsExited = true; });
    child.on('exit', () => { child._aifsExited = true; });
    child.unref();
    return child;
  } catch {
    return null;
  }
}

/**
 * Spawn a listener for `record` (already saved with listener.stop_token) and wait
 * up to waitMs for the probe to report it as ours. Returns its pid or null.
 */
async function launchListener({ listenerEntry, port, installKey, record, waitMs }) {
  const child = spawnListener(listenerEntry);
  if (!child) return null;
  const p = await waitForProbe(port, { installKey, state: record.state }, 'ours', waitMs, 100, () => child._aifsExited === true);
  if (p.status === 'ours') return Number.isInteger(p.info?.pid) ? p.info.pid : child.pid ?? null;
  // Never answered as ours: it's our own child, started a moment ago, so stopping it is safe.
  if (child.pid && !child._aifsExited) { try { process.kill(child.pid); } catch { /* gone */ } }
  return null;
}

// ─── Responses ────────────────────────────────────────────────────────

function startResponse(provider, record, { reused, flow, portBusy = false, listenerFailed = false }) {
  const url = record.link;
  if (portBusy) {
    return {
      status: 'awaiting_code', flow: 'paste', auth_url: url, reused: !!reused, port_busy: true,
      message: `Port ${record.listener?.port ?? AUTH_PORT} is held by another program, so this sign-in uses the paste flow. ${AGENT.paste}`,
      member_message: MESSAGES.M12(provider, url),
    };
  }
  if (flow === 'loopback') {
    return {
      status: 'awaiting_callback', flow: 'loopback', auth_url: url, reused: !!reused,
      message: AGENT.loopback,
      member_message: reused ? MESSAGES.M10(provider, url) : MESSAGES.M9(provider, url),
    };
  }
  return {
    status: 'awaiting_code', flow: 'paste', auth_url: url, reused: !!reused,
    message: listenerFailed
      ? `The sign-in listener couldn't start on this computer, so this sign-in uses the paste flow. ${AGENT.paste}`
      : AGENT.paste,
    member_message: reused ? MESSAGES.M10p(provider, url) : MESSAGES.M8(provider, url),
  };
}

function authenticatedResponse(provider, email) {
  const who = email || 'unknown';
  return {
    status: 'authenticated',
    user_identity: who,
    message: `Signed in to ${provider.service} as ${who}. Show member_message.`,
    member_message: MESSAGES.M15(provider, who),
  };
}

// ─── start ────────────────────────────────────────────────────────────

/**
 * aifs_authenticate action "start" (part A §2.6.3).
 *   listenerEntry  the file the listener child runs (each adapter's exec.mjs passes
 *                  fileURLToPath(import.meta.url)); null forces the paste flow
 *   port           the sign-in port (3939; tests pass another)
 *   spawnWaitMs    how long to wait for a new listener to answer (3 s)
 */
export async function startSignIn({
  adapter, credentialStore, force = false, port = AUTH_PORT, now = Date.now(), listenerEntry = null,
  spawnWaitMs = 3000,
} = {}) {
  const provider = providerOf(adapter);
  const installKey = installKeyFor(credentialStore);
  const pasteOnly = isSandboxedEnv() || !listenerEntry;

  // 1. Reuse the sign-in that is waiting (rule 1). Never changes link, state or verifier.
  if (!force) {
    const p = await readPendingAuth(credentialStore, now);
    const s = p ? await adapter.signInSecrets(p) : null;
    if (p && s && s.state && s.code_verifier) {
      if (p.flow === 'paste' || pasteOnly) {
        return startResponse(provider, p, { reused: true, flow: 'paste' });
      }
      const probe = await probeListener(port, { installKey, state: p.state });
      if (probe.status === 'ours') return startResponse(provider, p, { reused: true, flow: 'loopback' });
      if (probe.status === 'free') {
        const listener = { pid: null, stop_token: newStopToken(), started: now, port };
        const withListener = await updatePendingAuth(credentialStore, { listener });
        const pid = withListener
          ? await launchListener({ listenerEntry, port, installKey, record: withListener, waitMs: spawnWaitMs })
          : null;
        if (pid) {
          const rec = await updatePendingAuth(credentialStore, { flow: 'loopback', listener: { ...listener, pid } });
          return startResponse(provider, rec || p, { reused: true, flow: 'loopback' });
        }
        const rec = await updatePendingAuth(credentialStore, { flow: 'paste', listener: null });
        return startResponse(provider, rec || p, { reused: true, flow: 'paste', listenerFailed: true });
      }
      const rec = await updatePendingAuth(credentialStore, { flow: 'paste', listener: null });
      return startResponse(provider, { ...(rec || p), listener: { port } }, { reused: true, flow: 'paste', portBusy: true });
    }
  }

  // 2. A new sign-in. Stop the listener of the record it replaces (this install's own).
  const old = await readPendingAuthAny(credentialStore);
  if (old?.listener) await stopListener(old, { installKey });
  if (force) await adapter.clearSignInSecrets();
  const made = await adapter.createSignIn({ fresh: true, state: newState() });
  const record = {
    schema: PENDING_AUTH_SCHEMA,
    backend: provider.backend,
    status: 'pending',
    created: now,
    link: made.auth_url,
    state: made.state,
    ...(made.code_verifier ? { code_verifier: made.code_verifier } : {}),
    flow: 'paste',
    listener: null,
    install_key: installKey,
    user_identity: null,
    error: null,
  };

  // 3. Save the record first (the listener reads it at start).
  const saved = await writePendingAuthResult(credentialStore, record, now);
  if (!saved.ok) {
    await adapter.clearSignInSecrets();
    const detail = firstSentence(saved.error?.message || 'the credential folder could not be written');
    throw refusal('pending_not_saved',
      `Could not save the sign-in in progress in the credential folder (${detail}). Show member_message; nothing is waiting.`,
      { pendingKept: false, retryable: true, memberMessage: MESSAGES.M18(provider, detail) });
  }

  // 4. Choose the flow.
  if (pasteOnly) return startResponse(provider, record, { reused: false, flow: 'paste' });
  const probe = await probeListener(port, { installKey, state: record.state });
  if (probe.status !== 'free') {
    return startResponse(provider, { ...record, listener: { port } }, { reused: false, flow: 'paste', portBusy: true });
  }
  const listener = { pid: null, stop_token: newStopToken(), started: now, port };
  const withListener = await updatePendingAuth(credentialStore, { listener });
  const pid = withListener
    ? await launchListener({ listenerEntry, port, installKey, record: withListener, waitMs: spawnWaitMs })
    : null;
  if (pid) {
    const rec = await updatePendingAuth(credentialStore, { flow: 'loopback', listener: { ...listener, pid } });
    return startResponse(provider, rec || record, { reused: false, flow: 'loopback' });
  }
  await updatePendingAuth(credentialStore, { listener: null });
  return startResponse(provider, record, { reused: false, flow: 'paste', listenerFailed: true });
}

// ─── complete ─────────────────────────────────────────────────────────

function isLive(r, now) {
  return !!r && r.schema === PENDING_AUTH_SCHEMA && typeof r.created === 'number'
    && now - r.created < PENDING_AUTH_MAX_AGE_MS;
}

async function finishCompleted({ adapter, credentialStore, provider, record }) {
  await adapter.clearSignInSecrets();
  await clearPendingAuth(credentialStore);
  return authenticatedResponse(provider, record.user_identity);
}

function providerErrorRefusal(provider, record, error) {
  return refusal('provider_error',
    `The sign-in provider returned an error (${error}). ${AGENT.kept}`,
    { pendingKept: true, authUrl: record.link, memberMessage: MESSAGES.M16(provider, record.link, error), extra: { provider_error: error } });
}

function mismatchNotKept(provider) {
  return refusal('state_mismatch',
    `The pasted address doesn't belong to a sign-in in progress here; nothing was exchanged. ${AGENT.notKept}`,
    { pendingKept: false, memberMessage: MESSAGES.M13b(provider) });
}

function mismatchKept(provider, record) {
  return refusal('state_mismatch',
    `The pasted address is for another sign-in attempt; nothing was exchanged. ${AGENT.kept}`,
    { pendingKept: true, authUrl: record.link, memberMessage: MESSAGES.M13a(provider, record.link, record.flow) });
}

/**
 * aifs_authenticate action "complete" (part A §2.6.4).
 *   auth_code  exactly what the member pasted: the whole redirected address (or its
 *              query string) carrying code and state; a bare code is refused
 *   waitMs     with nothing pasted on a loopback sign-in, how long to wait for the
 *              listener (20 s)
 */
export async function completeSignIn({
  adapter, credentialStore, auth_code, waitMs = 20000, now = Date.now(), pollMs = 500,
} = {}) {
  const provider = providerOf(adapter);
  let r = await readPendingAuthAny(credentialStore);
  const live = isLive(r, now);
  const parsed = parseRedirect(auth_code);

  // Nothing pasted.
  if (parsed.kind === 'empty') {
    if (r?.status === 'completed') return finishCompleted({ adapter, credentialStore, provider, record: r });
    if (live && r.status === 'failed') {
      await updatePendingAuth(credentialStore, { status: 'pending', error: null }, { state: r.state, status: 'failed' });
      throw providerErrorRefusal(provider, r, r.error || 'error');
    }
    if (live && r.status === 'pending' && r.flow === 'loopback') {
      const until = Date.now() + waitMs;
      while (Date.now() < until) {
        await sleep(Math.min(pollMs, Math.max(0, until - Date.now())));
        const cur = await readPendingAuthAny(credentialStore);
        if (!cur || !statesMatch(cur.state, r.state)) { r = null; break; }
        if (cur.status === 'completed') return finishCompleted({ adapter, credentialStore, provider, record: cur });
        if (cur.status === 'failed') {
          await updatePendingAuth(credentialStore, { status: 'pending', error: null }, { state: cur.state, status: 'failed' });
          throw providerErrorRefusal(provider, cur, cur.error || 'error');
        }
      }
      if (r) {
        return {
          status: 'awaiting_callback', flow: 'loopback', auth_url: r.link, waited: true,
          message: 'No sign-in received yet. Show member_message. If the member pastes an address, call complete with it as auth_code; if they say they\'ve signed in, call complete with no auth_code again.',
          member_message: MESSAGES.M11(provider, r.link),
        };
      }
    } else if (live && r.status === 'pending') {
      throw refusal('code_missing',
        `No authorization code provided: nothing was pasted. ${AGENT.kept}`,
        { pendingKept: true, authUrl: r.link, memberMessage: MESSAGES.M20(provider, r.link) });
    }
    throw refusal('no_pending_sign_in',
      `There is no sign-in in progress here. ${AGENT.notKept}`,
      { pendingKept: false, memberMessage: MESSAGES.M21(provider) });
  }

  // Only a code (or an address without state).
  if (parsed.kind === 'code_only') {
    if (r?.status === 'completed') return finishCompleted({ adapter, credentialStore, provider, record: r });
    const kept = !!(live && (r.status === 'pending' || r.status === 'failed'));
    throw refusal('whole_url_required',
      `Only a code was pasted; the whole redirected address (with code and state) is needed. Nothing was exchanged. ${kept ? AGENT.kept : AGENT.notKept}`,
      { pendingKept: kept, authUrl: kept ? r.link : null, retryable: true,
        memberMessage: kept ? MESSAGES.M14(provider) : MESSAGES.M14short(provider) });
  }

  const waiting = live && (r.status === 'pending' || r.status === 'failed');

  // The provider's error came back in the pasted address.
  if (parsed.kind === 'provider_error') {
    if (waiting && statesMatch(parsed.state, r.state)) {
      if (r.status === 'failed') await updatePendingAuth(credentialStore, { status: 'pending', error: null }, { state: r.state, status: 'failed' });
      throw providerErrorRefusal(provider, r, parsed.error);
    }
    if (!waiting) throw mismatchNotKept(provider);
    const s = await adapter.signInSecrets(r);
    throw s ? mismatchKept(provider, r) : mismatchNotKept(provider);
  }

  // A whole address with code and state.
  if (r?.status === 'completed' && statesMatch(parsed.state, r.state)) {
    return finishCompleted({ adapter, credentialStore, provider, record: r });
  }
  if (!waiting) throw mismatchNotKept(provider);
  const s = await adapter.signInSecrets(r);
  if (!s) throw mismatchNotKept(provider);
  if (!statesMatch(parsed.state, s.state)) throw mismatchKept(provider, r);

  const lock = typeof adapter.withCredentialLock === 'function'
    ? (fn) => adapter.withCredentialLock(fn)
    : (fn) => fn();
  let outcome;
  try {
    outcome = await lock(async () => {
      const cur = await readPendingAuthAny(credentialStore);
      if (!cur || !statesMatch(cur.state, r.state)) return { kind: 'mismatch' };
      if (cur.status === 'completed') return { kind: 'done', user_identity: cur.user_identity };
      const res = await adapter.exchangeCode({ code: parsed.code, code_verifier: s.code_verifier });
      const id = res?.user_identity || 'unknown';
      await writeIdentity(credentialStore, id);
      await updatePendingAuth(credentialStore, { status: 'completed', user_identity: id, error: null });
      await adapter.clearSignInSecrets();
      return { kind: 'done', user_identity: id };
    });
  } catch (err) {
    // An exchange error keeps the adapter's handling; the record stays pending, so the
    // same link still works.
    if (err instanceof AifsError && err.code === 'AUTH_FAILED') {
      const d = err.details || {};
      err.details = {
        ...d,
        pending_kept: true,
        auth_url: r.link,
        ...(d.retryable === true && !d.member_message ? { member_message: MESSAGES.M17(provider, r.link) } : {}),
      };
    }
    throw err;
  }
  if (outcome.kind === 'mismatch') throw mismatchNotKept(provider);
  await clearPendingAuth(credentialStore);
  return authenticatedResponse(provider, outcome.user_identity);
}

// ─── The listener ─────────────────────────────────────────────────────

function defaultLogPath() {
  const cfg = process.env.AIFS_CONFIG_PATH;
  return cfg ? join(dirname(resolve(cfg)), '.agent-index', 'auth-listener.log') : null;
}

/**
 * Listener mode (part A §2.6.6): entered from the executor's main() when
 * argv[2] === '--aifs-auth-listener', after loadConfig and adapter.initialize.
 * Serves the pending sign-in in the credential folder until it is completed,
 * replaced, cleared or 10 minutes old, then resolves with the exit reason
 * (the caller exits the process).
 *   port    defaults to the record's listener.port, else 3939
 *   logPath defaults to {project_dir}/.agent-index/auth-listener.log; never holds
 *           a code, verifier, state or token
 */
export async function runAuthListener({ adapter, credentialStore, port, logPath, pollMs = 2000 } = {}) {
  // Proxy dispatcher and trusted proxy certificate, as every executor call does first.
  initEnvironment();
  const provider = providerOf(adapter);
  const logFile = logPath === undefined ? defaultLogPath() : logPath;
  const log = (line) => {
    if (!logFile) return;
    try { appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`); } catch { /* best effort */ }
  };
  if (logFile) {
    try { mkdirSync(dirname(logFile), { recursive: true }); writeFileSync(logFile, ''); } catch { /* best effort */ }
  }

  const start = await readPendingAuthAny(credentialStore);
  if (!start || start.schema !== PENDING_AUTH_SCHEMA || start.status !== 'pending'
      || typeof start.state !== 'string' || typeof start.created !== 'number'
      || Date.now() - start.created >= PENDING_AUTH_MAX_AGE_MS) {
    log('start: no pending sign-in; exit');
    return 'no_pending_sign_in';
  }
  const state = start.state;
  const stopToken = start.listener?.stop_token || null;
  const listenPort = port ?? start.listener?.port ?? AUTH_PORT;
  const installKey = start.install_key || installKeyFor(credentialStore);
  const deadline = start.created + PENDING_AUTH_MAX_AGE_MS;
  log(`start: port ${listenPort}, pid ${process.pid}`);

  return new Promise((done) => {
    let finished = false;
    let timer = null;
    // Code replies are handled one at a time (review round 2, item 3): two browser requests
    // carrying the code (a reload, a double click, a prefetch) must not both exchange it, even
    // when the adapter's credential lock is re-entrant within this process.
    let codeChain = Promise.resolve();
    const server = createServer((req, res) => { handle(req, res).catch(() => {
      try { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('Internal error'); } catch { /* ended */ }
    }); });

    const shutdown = (reason) => {
      if (finished) return;
      finished = true;
      if (timer) clearInterval(timer);
      log(`exit: ${reason}`);
      server.close(() => done(reason));
      // Idle keep-alive sockets only: a reply still being handled gets its page.
      try { server.closeIdleConnections?.(); } catch { /* older Node */ }
    };

    const send = (res, status, type, body, after) => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', Connection: 'close' });
      res.end(body, after);
    };

    async function handle(req, res) {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === STATUS_PATH && req.method === 'GET') {
        send(res, 200, 'application/json', JSON.stringify({
          listener: LISTENER_NAME, install_key: installKey, state_digest: stateDigest(state),
          pid: process.pid, expires: deadline,
        }));
        return;
      }
      if (url.pathname === STOP_PATH && req.method === 'POST') {
        const given = req.headers[STOP_HEADER];
        if (stopToken && typeof given === 'string' && statesMatch(given, stopToken)) {
          send(res, 204, 'text/plain', '', () => shutdown('stop request'));
        } else {
          send(res, 403, 'text/plain', 'Forbidden');
        }
        return;
      }
      const code = url.searchParams.get('code');
      const replyState = url.searchParams.get('state');
      const error = url.searchParams.get('error');
      if (!code && !replyState && !error) {
        send(res, 404, 'text/plain', 'Not found');
        return;
      }
      if (finished) {
        send(res, 200, 'text/html; charset=utf-8', PAGES.P2());
        return;
      }
      if (!statesMatch(replyState, state)) {
        log('foreign reply');
        send(res, 200, 'text/html; charset=utf-8', PAGES.P2());
        return;
      }
      if (error && !code) {
        // Only mark this sign-in failed if the record on disk is still this one and
        // still waiting (a forced start or a completed paste must not be overwritten).
        const marked = await updatePendingAuth(credentialStore, { status: 'failed', error }, { state, status: 'pending' });
        if (!marked) {
          log('foreign or finished reply');
          send(res, 200, 'text/html; charset=utf-8', PAGES.P2());
          return;
        }
        log('failed: provider error');
        send(res, 200, 'text/html; charset=utf-8', PAGES.P3(provider, error));
        return;
      }
      if (!code) {
        send(res, 200, 'text/html; charset=utf-8', PAGES.P2());
        return;
      }
      const lock = typeof adapter.withCredentialLock === 'function'
        ? (fn) => adapter.withCredentialLock(fn)
        : (fn) => fn();
      let outcome;
      try {
        const run = codeChain.then(() => lock(async () => {
          const cur = await readPendingAuthAny(credentialStore);
          if (!cur) return 'done_elsewhere';
          if (!statesMatch(cur.state, state)) return 'replaced';
          if (cur.status === 'completed') return 'done_elsewhere';
          const s = await adapter.signInSecrets(cur);
          if (!s) return 'no_secrets';
          const result = await adapter.exchangeCode({ code, code_verifier: s.code_verifier });
          const id = result?.user_identity || 'unknown';
          await writeIdentity(credentialStore, id);
          await updatePendingAuth(credentialStore, { status: 'completed', user_identity: id, error: null });
          await adapter.clearSignInSecrets();
          return 'completed';
        }));
        codeChain = run.catch(() => {});
        outcome = await run;
      } catch (err) {
        log('exchange failed');
        send(res, 200, 'text/html; charset=utf-8', PAGES.P4(err?.message || String(err)));
        return;
      }
      if (outcome === 'completed' || outcome === 'done_elsewhere') {
        log(outcome === 'completed' ? 'completed' : 'completed elsewhere');
        send(res, 200, 'text/html; charset=utf-8', PAGES.P1(), () => shutdown(outcome));
      } else if (outcome === 'replaced') {
        send(res, 200, 'text/html; charset=utf-8', PAGES.P2(), () => shutdown('record replaced'));
      } else {
        send(res, 200, 'text/html; charset=utf-8',
          PAGES.P4('This sign-in can\'t be completed here; go back to your agent session and start again'),
          () => shutdown('no usable secrets'));
      }
    }

    server.once('error', (err) => {
      finished = true;
      log(`bind failed: ${err.code || err.message}`);
      done(err.code === 'EADDRINUSE' ? 'port_in_use' : 'bind_failed');
    });

    server.listen(listenPort, '127.0.0.1', () => {
      log('bind: ok');
      timer = setInterval(async () => {
        if (finished) return;
        if (Date.now() >= deadline) { shutdown('deadline'); return; }
        const cur = await readPendingAuthAny(credentialStore);
        if (!cur) shutdown('record cleared');
        else if (!statesMatch(cur.state, state)) shutdown('record replaced');
        else if (cur.status === 'completed') shutdown('completed elsewhere');
      }, pollMs);
    });
  });
}
