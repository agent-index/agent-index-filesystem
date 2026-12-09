/**
 * @agent-index/filesystem — Core MCP server for the Agent Index remote filesystem.
 *
 * This package provides the backend-agnostic MCP server, tool definitions,
 * config loader, and typed error classes. Backend adapters (Google Drive,
 * OneDrive, S3) import from this package and provide their own entry point.
 *
 * Usage from an adapter package:
 *
 *   import { loadConfig, startServer } from '@agent-index/filesystem';
 *   import { MyAdapter } from './adapters/my-adapter.js';
 *
 *   const config = await loadConfig();
 *   const adapter = new MyAdapter();
 *   await adapter.initialize(config.connection, config.auth.credentialStore);
 *   await startServer(adapter, config);
 */

export { initEnvironment, isSandboxedEnv } from './env.js';
export { testDomainReachability, testAllDomains } from './network.js';
export { loadConfig } from './config.js';
export { createServer, startServer } from './server.js';
export { classifyRefreshError, refreshNeedsAuth, classifyTokenResponse } from './refresh-errors.js';
export {
  startSignIn,
  completeSignIn,
  runAuthListener,
  parseRedirect,
  statesMatch,
  probeListener,
  stopListener,
  installKeyFor,
  AUTH_PORT,
  LISTENER_FLAG,
} from './sign-in.js';
export { checkArgs, suggestArg, contentSources, ARG_ALIASES } from './arg-check.js';
export {
  PathCache,
  loadPathCache,
  savePathCache,
  PATH_CACHE_FILENAME,
  PATH_CACHE_MAX_AGE_MS,
  PATH_CACHE_MAX_ENTRIES,
  PATH_CACHE_SCHEMA,
} from './path-cache.js';
export { createTrace, NO_TRACE } from './trace.js';
export {
  PERMISSIONS_LISTING_VERSION,
  listingVisible,
  listingHidden,
  hasOwnerOrEditor,
  isListingV2,
  HIDDEN_MESSAGE,
} from './permissions.js';
export { stripDebugFields, DEBUG_FIELDS } from './exec-util.js';
export {
  resolveOrgMap,
  saveOrgMap,
  buildPrefixes,
  matchOrgPrefix,
  canonicalizeArgs,
  touchesMappedPrefix,
  isProtectedOrgPath,
  missingSegments,
  needsOrgMap,
  hasBareIdAnchor,
  pathArgs,
  mimeTypeFor,
  IDEMPOTENT_TOOLS,
  ORG_MAP_FILENAME,
} from './org-map.js';
export {
  readPendingAuth,
  readPendingAuthAny,
  writePendingAuth,
  updatePendingAuth,
  clearPendingAuth,
  reusedAuthResponse,
  writeIdentity,
  readIdentity,
  memberHash,
  bootstrapState,
  authStatusResponse,
  isTransientAuth,
  TRANSIENT_AUTH_REASONS,
  PENDING_AUTH_MAX_AGE_MS,
} from './session-state.js';
export {
  AifsError,
  FileNotFoundError,
  PathNotFoundError,
  AccessDeniedError,
  NotAuthenticatedError,
  WriteConflictError,
  NotEmptyError,
  AuthFailedError,
  BackendError,
  NotProvisionedError,
  RevisionConflictError,
  CreateDeniedError,
  DuplicateFileError,
  classify403,
  errorReason,
  responseForUnknownError,
} from './errors.js';
