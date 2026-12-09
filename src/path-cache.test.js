// Path cache (library 2.4.0; technical design part E §2.3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PathCache, loadPathCache, savePathCache, PATH_CACHE_FILENAME, PATH_CACHE_MAX_AGE_MS, PATH_CACHE_MAX_ENTRIES,
} from './path-cache.js';

const dir = () => mkdtemp(join(tmpdir(), 'pcache-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fileOf = (d) => join(d, PATH_CACHE_FILENAME);

test('PathCache: set of an equal value stays clean, a changed or new value is dirty; delete and clear', () => {
  const c = new PathCache([['/a', { id: '1', mimeType: 'x' }]]);
  assert.equal(c.dirty, false);
  c.set('/a', { id: '1', mimeType: 'x' });
  assert.equal(c.dirty, false);
  c.set('/a', { id: '2', mimeType: 'x' });
  assert.equal(c.dirty, true);
  c.markClean();
  c.set('/b', { id: '3' });
  assert.equal(c.dirty, true);
  c.markClean();
  assert.equal(c.delete('/nope'), false);
  assert.equal(c.dirty, false);
  assert.equal(c.delete('/b'), true);
  assert.equal(c.dirty, true);
  c.markClean();
  new PathCache().clear();
  c.clear();
  assert.equal(c.dirty, true);
  assert.ok(c instanceof Map);
});

test('load and save: a fresh file loads clean with createdAt; a clean save writes nothing; a dirty save keeps the timestamp', async () => {
  const d = await dir();
  const now = Date.now();
  await writeFile(fileOf(d), JSON.stringify({ schema: 2, drive_id: 'SD1', timestamp: now - 1000, entries: { '/a': { id: '1' } } }));
  const c = await loadPathCache(d, { scope: 'SD1', now });
  assert.equal(c.dirty, false);
  assert.equal(c.createdAt, now - 1000);
  assert.deepEqual(c.get('/a'), { id: '1' });
  const before = await stat(fileOf(d));
  const bytes = await readFile(fileOf(d), 'utf-8');
  await sleep(20);
  assert.equal(await savePathCache(d, c, { scope: 'SD1', now }), 'unchanged');
  assert.equal((await stat(fileOf(d))).mtimeMs, before.mtimeMs);
  assert.equal(await readFile(fileOf(d), 'utf-8'), bytes);
  c.set('/b', { id: '2' });
  assert.equal(await savePathCache(d, c, { scope: 'SD1', now: now + 5000 }), 'saved');
  assert.equal(c.dirty, false);
  const saved = JSON.parse(await readFile(fileOf(d), 'utf-8'));
  assert.deepEqual(saved, { schema: 2, drive_id: 'SD1', timestamp: now - 1000, entries: { '/a': { id: '1' }, '/b': { id: '2' } } });
  assert.equal(await savePathCache(d, c, { scope: 'SD1', force: true }), 'saved');
});

test('expiry: 30 minutes + 1 ms old loads empty, and its next save stamps now', async () => {
  const d = await dir();
  const now = 10_000_000;
  await writeFile(fileOf(d), JSON.stringify({ schema: 2, drive_id: null, timestamp: now - PATH_CACHE_MAX_AGE_MS - 1, entries: { '/a': { id: '1' } } }));
  const c = await loadPathCache(d, { scope: null, now });
  assert.equal(c.size, 0);
  assert.equal(c.createdAt, null);
  c.set('/b', { id: '2' });
  assert.equal(await savePathCache(d, c, { scope: null, now }), 'saved');
  assert.equal(JSON.parse(await readFile(fileOf(d), 'utf-8')).timestamp, now);
  assert.equal(c.createdAt, now);
  // exactly 30 minutes old still loads
  await writeFile(fileOf(d), JSON.stringify({ schema: 2, drive_id: null, timestamp: now - PATH_CACHE_MAX_AGE_MS, entries: { '/a': { id: '1' } } }));
  assert.equal((await loadPathCache(d, { scope: null, now })).size, 1);
});

test('another schema or scope, a 2.8.0 OneDrive file, an unreadable file -> empty', async () => {
  const d = await dir();
  const now = Date.now();
  const entries = { '/a': { id: '1' } };
  await writeFile(fileOf(d), JSON.stringify({ schema: 1, drive_id: 'SD1', timestamp: now, entries }));
  assert.equal((await loadPathCache(d, { scope: 'SD1', now })).size, 0);
  await writeFile(fileOf(d), JSON.stringify({ schema: 2, drive_id: 'SD2', timestamp: now, entries }));
  assert.equal((await loadPathCache(d, { scope: 'SD1', now })).size, 0);
  await writeFile(fileOf(d), JSON.stringify({ timestamp: now, entries })); // onedrive 2.8.0
  assert.equal((await loadPathCache(d, { scope: 'site|drive', now })).size, 0);
  await writeFile(fileOf(d), '{"schema":2,"drive_id":"SD1","timest');
  assert.equal((await loadPathCache(d, { scope: 'SD1', now })).size, 0);
  assert.equal((await loadPathCache(join(d, 'missing'), { scope: 'SD1', now })).size, 0);
});

test('pruning at 2000 entries; an unwritable folder -> failed, no throw; a plain Map is always written', async () => {
  const d = await dir();
  const c = new PathCache();
  for (let i = 0; i < PATH_CACHE_MAX_ENTRIES + 50; i++) c.set(`/p${i}`, { id: String(i) });
  assert.equal(await savePathCache(d, c, { scope: null }), 'saved');
  assert.equal(Object.keys(JSON.parse(await readFile(fileOf(d), 'utf-8')).entries).length, PATH_CACHE_MAX_ENTRIES);
  const blocker = join(d, 'a-file');
  await writeFile(blocker, 'x');
  const dirty = new PathCache();
  dirty.set('/a', { id: '1' });
  assert.equal(await savePathCache(join(blocker, 'creds'), dirty, { scope: null }), 'failed');
  assert.equal(await savePathCache(d, new Map([['/m', { id: 'm' }]]), { scope: null }), 'saved');
});
