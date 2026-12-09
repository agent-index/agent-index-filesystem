// Verbose trace (library 2.4.0; technical design part E §2.4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTrace } from './trace.js';

function clock(times) {
  let i = 0;
  return () => times[Math.min(i++, times.length - 1)];
}

test('disabled: nothing is written, timed still runs and returns', async () => {
  const out = [];
  const t = createTrace({ enabled: false, write: (s) => out.push(s) });
  t('hello');
  assert.equal(await t.timed('x', async () => 42), 42);
  t.summary('aifs_read');
  assert.equal(t.enabled, false);
  assert.deepEqual(out, []);
});

test('enabled: line format with an injected clock; timed with a note; counts and summary', async () => {
  const out = [];
  // t0=1000; trace line at 1012.4; timed starts 1020, ends 1045.6, stamp 1046; summary stamp 1100
  const t = createTrace({ enabled: true, write: (s) => out.push(s), now: clock([1000, 1012.4, 1020, 1045.6, 1046, 1100]) });
  t('org map: /shared -> prefix /shared (id 1AB)');
  const v = await t.timed('resolve /shared/a: files.list in 1AB', async () => { t.note('-> 1PZ'); return 'ok'; });
  assert.equal(v, 'ok');
  t.hit(); t.hit(); t.miss();
  const line = t.summary('aifs_read');
  assert.deepEqual(out, [
    'aifs: [+12ms] org map: /shared -> prefix /shared (id 1AB)\n',
    'aifs: [+46ms] resolve /shared/a: files.list in 1AB (26 ms) -> 1PZ\n',
    'aifs: [+100ms] aifs_read done: 1 backend call(s), 26 ms in backend calls, cache 2 hit(s) / 1 miss(es)\n',
  ]);
  assert.match(line, /aifs_read done: 1 backend call\(s\)/);
  assert.deepEqual(t.stats(), { calls: 1, callMs: 26, hits: 2, misses: 1 });
});

test('timed: a failing call is counted, marked and rethrown; a failing writer never throws', async () => {
  const out = [];
  const t = createTrace({ enabled: true, write: (s) => out.push(s) });
  await assert.rejects(() => t.timed('resolve /x', async () => { throw new Error('nope'); }), /nope/);
  assert.match(out[0], /resolve \/x \(\d+ ms\) -> failed\n$/);
  assert.equal(t.stats().calls, 1);
  const quiet = createTrace({ enabled: true, write: () => { throw new Error('closed'); } });
  quiet('still fine');
  assert.equal(await quiet.timed('a', async () => 1), 1);
});
