/**
 * Executor helpers shared by both adapters (shared library 2.4.0; moved from
 * the adapters' exec.mjs so the adapters' writeBatch can use them too).
 */

/** Debug / internal fields left out of responses unless verbose. */
export const DEBUG_FIELDS = new Set(['debug', 'raw_response', '_trace', '_timing']);

/**
 * Default-quiet: strip debug/internal fields from a response, recursively.
 * With { verbose: true } (AIFS_VERBOSE=1 or --verbose) the value is returned as is.
 */
export function stripDebugFields(value, { verbose = false } = {}) {
  if (verbose || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => stripDebugFields(v));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (DEBUG_FIELDS.has(k)) continue;
    out[k] = stripDebugFields(v);
  }
  return out;
}
