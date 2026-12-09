/**
 * Saved path lookups for both executors (shared library 2.4.0; core 4.3.0
 * technical design part E §2.3; C2 #20, E9). Replaces the two copies of
 * loadPathCache / savePathCache in the adapters' exec.mjs.
 *
 * File `{credential_store}/path-cache.json`:
 *   { "schema": 2, "drive_id": <scope>, "timestamp": <first-save ms>, "entries": { "<path>": {...} } }
 * gdrive's scope is connection.drive_id (or null); OneDrive's is
 * "{site_id}|{drive_id}" (or null). A file of another schema or scope, an
 * unreadable one, or one whose first save is more than 30 minutes old loads
 * as an empty cache. A cache lives 30 minutes from its first save, however
 * often it is updated, and is written only when it changed.
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

export const PATH_CACHE_FILENAME = 'path-cache.json';
export const PATH_CACHE_MAX_AGE_MS = 30 * 60 * 1000; // from the FIRST save; never extended
export const PATH_CACHE_MAX_ENTRIES = 2000;
export const PATH_CACHE_SCHEMA = 2;

const same = (a, b) => {
  try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
};

/** A Map that knows whether it changed since it was loaded or last saved. */
export class PathCache extends Map {
  constructor(entries) {
    super();
    this._dirty = false;
    this.createdAt = null;
    if (entries) for (const [k, v] of entries) super.set(k, v);
  }

  set(k, v) {
    if (!super.has(k) || !same(super.get(k), v)) this._dirty = true;
    return super.set(k, v);
  }

  delete(k) {
    const had = super.delete(k);
    if (had) this._dirty = true;
    return had;
  }

  clear() {
    if (this.size > 0) this._dirty = true;
    super.clear();
  }

  get dirty() {
    return this._dirty === true;
  }

  markClean() {
    this._dirty = false;
  }
}

/** Load the saved cache; always a clean PathCache (empty when unusable). */
export async function loadPathCache(credentialStore, { scope = null, now = Date.now() } = {}) {
  const empty = new PathCache();
  if (!credentialStore) return empty;
  try {
    const data = JSON.parse(await readFile(join(credentialStore, PATH_CACHE_FILENAME), 'utf-8'));
    if (!data || data.schema !== PATH_CACHE_SCHEMA) return empty;
    if ((data.drive_id ?? null) !== (scope ?? null)) return empty;
    if (typeof data.timestamp !== 'number' || now - data.timestamp > PATH_CACHE_MAX_AGE_MS) return empty;
    const entries = data.entries && typeof data.entries === 'object' ? Object.entries(data.entries) : [];
    const cache = new PathCache(entries);
    cache.createdAt = data.timestamp;
    return cache;
  } catch {
    return empty;
  }
}

/**
 * Save the cache when it changed (or with force). Returns 'saved' | 'unchanged' | 'failed';
 * never throws. A cache that isn't a PathCache (a plain Map) is always written.
 */
export async function savePathCache(credentialStore, cache, { scope = null, now = Date.now(), force = false } = {}) {
  if (!cache) return 'unchanged';
  const dirty = cache instanceof PathCache ? cache.dirty : true;
  if (!dirty && !force) return 'unchanged';
  if (!credentialStore) return 'failed';
  const timestamp = typeof cache.createdAt === 'number' ? cache.createdAt : now;
  const entries = {};
  let count = 0;
  for (const [key, value] of cache) {
    if (count >= PATH_CACHE_MAX_ENTRIES) break;
    entries[key] = value;
    count++;
  }
  try {
    await mkdir(credentialStore, { recursive: true });
    await writeFile(join(credentialStore, PATH_CACHE_FILENAME),
      JSON.stringify({ schema: PATH_CACHE_SCHEMA, drive_id: scope ?? null, timestamp, entries }), 'utf-8');
    if (cache instanceof PathCache) {
      cache.createdAt = timestamp;
      cache.markClean();
    }
    return 'saved';
  } catch {
    return 'failed';
  }
}
