// Test fixture: the listener child for sign-in.test.js. Plays the part of an
// adapter's exec.mjs started with --aifs-auth-listener: load the config, make
// the (fake) adapter, run the library's listener, exit.
import { loadConfig } from '../config.js';
import { runAuthListener, LISTENER_FLAG } from '../sign-in.js';
import { FakeSignInAdapter, readFakeConfig } from './fake-signin-adapter.mjs';

if (process.argv[2] === LISTENER_FLAG) {
  const config = await loadConfig();
  const store = config.auth.credentialStore;
  const adapter = new FakeSignInAdapter({ credentialStore: store });
  adapter.event('listener-start');
  const reason = await runAuthListener({ adapter, credentialStore: store, pollMs: readFakeConfig(store).pollMs ?? 2000 });
  adapter.event('listener-exit', { reason });
}
process.exit(0);
