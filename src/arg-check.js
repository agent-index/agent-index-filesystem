/**
 * Argument check for both executors (shared library 2.4.0; core 4.3.0 technical
 * design part E §2.2, §5; O25, CI-036). Replaces CI-018 Phase 1's warn-only
 * check: an argument a tool doesn't take is refused with INVALID_ARGS, naming
 * it, a suggestion and the arguments the tool takes. Each adapter passes its
 * own tables (tool-args.mjs). Runs before configuration, sign-in or any
 * network call.
 *
 * Arguments listed in warnOnly (the one-release list of what older core or
 * collection versions still send) keep the Phase 1 warning instead.
 * Content-source warnings (more than one of content, content_file,
 * content_stdin) stay warnings.
 */

/** Known confusions, checked before edit distance. */
export const ARG_ALIASES = Object.freeze({
  query: 'name_contains', q: 'name_contains', name: 'name_contains',
  recurse: 'recursive', deep: 'recursive',
  dest: 'destination', target: 'destination', src: 'source', from: 'source', to: 'destination',
  revision: 'if_revision', rev: 'if_revision', etag: 'if_revision', expected_revision: 'if_revision',
  file: 'path', filepath: 'path', file_path: 'path', folder: 'path', dir: 'path',
  inherited: 'include_inherited', include_inherit: 'include_inherited',
  data: 'content', body: 'content', text: 'content',
  contentFile: 'content_file', contentfile: 'content_file',
  code: 'auth_code', authCode: 'auth_code',
  limit: 'max_results', maxResults: 'max_results',
});

/**
 * Which content sources a write call (or batch entry) supplied, in the order the
 * executor checks them: content unless undefined/null (an empty string is a legal
 * empty file); content_file when a non-empty string; content_stdin only when true.
 */
export function contentSources(a) {
  const used = [];
  if (a.content !== undefined && a.content !== null) used.push('content');
  if (typeof a.content_file === 'string' && a.content_file.length > 0) used.push('content_file');
  if (a.content_stdin === true) used.push('content_stdin');
  return used;
}

/** Damerau-Levenshtein distance (optimal string alignment). */
function editDistance(a, b) {
  const m = a.length;
  const n = b.length;
  const d = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) d[i][0] = i;
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[m][n];
}

/**
 * The accepted argument `name` was probably meant to be, or null. Never
 * suggests a name outside `accepted`. In order: a known alias; a
 * case-insensitive match; a prefix either way (the shorter at least 4
 * characters); the closest name within edit distance 2 (1 for names of 4
 * characters or fewer). More than one candidate at any step: no suggestion.
 */
export function suggestArg(name, accepted) {
  if (typeof name !== 'string' || !name || !Array.isArray(accepted) || accepted.length === 0) return null;
  const lower = name.toLowerCase();
  // (a) alias
  for (const key of [name, lower]) {
    if (Object.hasOwn(ARG_ALIASES, key) && accepted.includes(ARG_ALIASES[key])) return ARG_ALIASES[key];
  }
  // (b) case
  const sameCase = accepted.filter((a) => a.toLowerCase() === lower);
  if (sameCase.length === 1) return sameCase[0];
  // (c) prefix
  const prefix = accepted.filter((a) => {
    const al = a.toLowerCase();
    return (al.startsWith(lower) || lower.startsWith(al)) && Math.min(al.length, lower.length) >= 4;
  });
  if (prefix.length === 1) return prefix[0];
  if (prefix.length > 1) return null;
  // (d) edit distance
  const limit = name.length <= 4 ? 1 : 2;
  let best = null;
  let bestD = Infinity;
  let tie = false;
  for (const a of accepted) {
    const dist = editDistance(lower, a.toLowerCase());
    if (dist > limit) continue;
    if (dist < bestD) { best = a; bestD = dist; tie = false; } else if (dist === bestD) { tie = true; }
  }
  return best && !tie ? best : null;
}

function describe(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'an array';
  if (typeof v === 'string') return 'a string';
  if (typeof v === 'number') return 'a number';
  if (typeof v === 'boolean') return 'a boolean';
  return `a ${typeof v}`;
}

const tick = (k) => `\`${k}\``;

function refusalMessage(head, unknown, suggestions, takes) {
  const keys = unknown.map(tick).join(', ');
  let hint = '';
  if (unknown.length === 1 && suggestions[unknown[0]]) {
    hint = ` (did you mean ${tick(suggestions[unknown[0]])}?)`;
  } else if (unknown.length > 1) {
    const clauses = unknown.filter((k) => suggestions[k]).map((k) => `${tick(suggestions[k])} for ${tick(k)}`);
    if (clauses.length) hint = ` (did you mean ${clauses.join(', ')}?)`;
  }
  return `${head} doesn't take ${keys}${hint}. ${takes}`;
}

/**
 * Check one tool call's arguments.
 *   toolArgs        { tool: [accepted argument names] } (the adapter's table)
 *   batchEntryArgs  keys an aifs_write_batch entry may carry
 *   warnOnly        { tool: [argument] } refused from the next release, warned now
 *   nextRelease     e.g. 'gdrive 2.14.0', named in the warn-only warning
 * Returns { error: null | { code: 'INVALID_ARGS', message, details }, warnings: string[] }.
 * Never throws (part E 2.2): an internal fault returns { error: null, warnings: [],
 * skipped: '<message>' }, and the executor writes
 * "aifs-exec: warning: argument check skipped (<message>)" to stderr itself.
 */
export function checkArgs(toolName, args, { toolArgs, batchEntryArgs = [], warnOnly = {}, nextRelease } = {}) {
  try {
    // 1. Unknown tool: the executor's UNKNOWN_TOOL stands.
    if (!toolArgs || !Object.hasOwn(toolArgs, toolName)) return { error: null, warnings: [] };
    const accepted = toolArgs[toolName] || [];
    const acceptedText = accepted.join(', ');
    const warnings = [];
    if (args === undefined) args = {};

    // 2. Arguments must be a JSON object.
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      const got = describe(args);
      return {
        error: {
          code: 'INVALID_ARGS',
          message: `${toolName}: arguments must be a JSON object, got ${got}.`,
          details: { tool: toolName, got },
        },
        warnings,
      };
    }

    // 3. Unknown top-level keys: warn-only or refused.
    const warnList = (warnOnly && Object.hasOwn(warnOnly, toolName) && Array.isArray(warnOnly[toolName])) ? warnOnly[toolName] : [];
    const unknown = Object.keys(args).filter((k) => !accepted.includes(k));
    const refused = [];
    for (const k of unknown) {
      if (warnList.includes(k)) {
        warnings.push(`${toolName}: ignored unknown argument "${k}" (accepted: ${acceptedText || 'none'}). From ${nextRelease || 'the next release'} this argument is refused.`);
      } else {
        refused.push(k);
      }
    }

    // 6. Content-source warnings (unchanged from Phase 1).
    if (toolName === 'aifs_write') {
      const used = contentSources(args);
      if (used.length > 1) {
        warnings.push(`aifs_write: more than one content source given (${used.join(', ')}); used ${used[0]}, ignored ${used.slice(1).join(', ')}`);
      }
    }

    // 5. The error for refused top-level keys.
    if (refused.length) {
      const suggestions = {};
      for (const k of refused) {
        const s = suggestArg(k, accepted);
        if (s) suggestions[k] = s;
      }
      const message = accepted.length === 0
        ? `${toolName} doesn't take any arguments; it got ${refused.map(tick).join(', ')}.`
        : refusalMessage(toolName, refused, suggestions, `It takes: ${acceptedText}.`);
      return {
        error: {
          code: 'INVALID_ARGS',
          message,
          details: { tool: toolName, unknown: refused, accepted: [...accepted], suggestions },
        },
        warnings,
      };
    }

    // 4. aifs_write_batch entries.
    if (toolName === 'aifs_write_batch' && Array.isArray(args.entries)) {
      for (let i = 0; i < args.entries.length; i++) {
        const e = args.entries[i];
        if (!e || typeof e !== 'object' || Array.isArray(e)) continue; // routeToolCall reports it
        const extra = Object.keys(e).filter((k) => !batchEntryArgs.includes(k));
        if (extra.length) {
          const suggestions = {};
          for (const k of extra) {
            const s = suggestArg(k, batchEntryArgs);
            if (s) suggestions[k] = s;
          }
          return {
            error: {
              code: 'INVALID_ARGS',
              message: refusalMessage(`aifs_write_batch entries[${i}]`, extra, suggestions, `An entry takes: ${batchEntryArgs.join(', ')}.`),
              details: { tool: toolName, unknown: extra, accepted: [...batchEntryArgs], suggestions, index: i },
            },
            warnings,
          };
        }
        const used = contentSources(e).filter((s) => s !== 'content_stdin');
        if (used.length > 1) {
          warnings.push(`aifs_write_batch: entries[${i}] has both content and content_file; used content, ignored content_file`);
        }
      }
    }
    return { error: null, warnings };
  } catch (err) {
    return { error: null, warnings: [], skipped: String(err?.message || err) };
  }
}
