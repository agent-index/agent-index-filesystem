/**
 * Verbose trace for the executors (shared library 2.4.0; core 4.3.0 technical
 * design part E §2.4; C2 #21). With AIFS_VERBOSE=1 or --verbose the executor
 * writes each path-resolution step and backend call, with timings, to stderr.
 * Never prints tokens, credentials or file content: paths, ids, counts and
 * times only.
 *
 *   const trace = createTrace({ enabled });
 *   trace('org map: /shared -> prefix /shared (id 1AB)');
 *   const r = await trace.timed('resolve /a: files.list in 1AB', async () => { ...; trace.note('-> 1PZ'); return x; });
 *   trace.hit(); trace.miss();          // path-cache hits and misses
 *   trace.summary('aifs_read');         // one closing line
 */
import { performance } from 'node:perf_hooks';

export function createTrace({ enabled = false, write = (s) => process.stderr.write(s), now = () => performance.now() } = {}) {
  const t0 = now();
  const notes = [];
  let calls = 0;
  let callMs = 0;
  let hits = 0;
  let misses = 0;
  const on = enabled === true;
  const stamp = () => `aifs: [+${Math.round(now() - t0)}ms]`;
  const emit = (msg) => {
    if (!on) return;
    try { write(`${stamp()} ${msg}\n`); } catch { /* a trace never fails a call */ }
  };

  const trace = (msg) => emit(msg);
  trace.enabled = on;

  /** Note a result inside timed(): shown after the duration (e.g. '-> found 1PZ', '-> none'). */
  trace.note = (s) => {
    if (notes.length) notes[notes.length - 1] = s;
  };

  /** Run one backend call, counting it and (when enabled) writing its duration. */
  trace.timed = async (label, fn) => {
    const start = now();
    notes.push(null);
    let failed = false;
    try {
      return await fn();
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      const note = notes.pop();
      const d = Math.round(now() - start);
      calls += 1;
      callMs += d;
      const suffix = note ? ` ${note}` : (failed ? ' -> failed' : '');
      emit(`${label} (${d} ms)${suffix}`);
    }
  };

  trace.hit = () => { hits += 1; };
  trace.miss = () => { misses += 1; };

  /** The closing line; written when enabled, and returned. */
  trace.summary = (tool = 'call') => {
    const line = `${tool} done: ${calls} backend call(s), ${Math.round(callMs)} ms in backend calls, cache ${hits} hit(s) / ${misses} miss(es)`;
    emit(line);
    return `${stamp()} ${line}`;
  };

  trace.stats = () => ({ calls, callMs: Math.round(callMs), hits, misses });
  return trace;
}

/** A trace that never writes (the adapters' default before setTrace). */
export const NO_TRACE = createTrace({ enabled: false });
