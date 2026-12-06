/**
 * Host handlers for Goobers instance remote parity (#4685).
 *
 * Delegates to the same host GoobersService and validateInstanceRoot used by
 * src/main/ipc/goobers-handlers.ts while loading services lazily via dynamic
 * import, enforcing every local gate (platform, manageDaemon, lifecycle lock),
 * rechecking authorization right before every side effect (zero await gap),
 * finishing post-commit follow-through with 409 committed on post-commit
 * revocation, capping response sizes, and redacting Goobers host paths and
 * secret values.
 */
import * as os from 'os';
import * as path from 'path';
import type { RunList, RunSummary } from '../../shared/goobers-api-types';
import type { GoobersConnectionState, RunListQuery } from '../../shared/goobers-types';
import {
  GOOBERS_OUTCOME_FILTERS,
  GOOBERS_PARITY_MAX_CURSOR_BYTES,
  GOOBERS_PARITY_MAX_RESPONSE_BYTES,
  GOOBERS_PARITY_MAX_RUNS_LIMIT,
  GOOBERS_PARITY_MAX_TIMESTAMP_BYTES,
  GOOBERS_PHASE_FILTERS,
  GOOBERS_POPULATION_FILTERS,
  GOOBERS_RUN_QUERY_KEYS,
  GOOBERS_TRIGGER_FILTERS,
  isRemoteGoobersErrorEnvelope,
  isValidGoobersRootPathInput,
  isValidGoobersSegment,
  type RemoteGoobersDaemonStartResult,
  type RemoteGoobersDaemonStopResult,
  type RemoteGoobersErrorEnvelope,
  type RemoteGoobersRootValidationResult,
} from '../../shared/remote-goobers-parity';
import { createDiagRedactor } from '../telemetry/diag-redaction';

export interface GoobersParityReply { status: number; body: unknown; committed?: boolean }

const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const QUOTED_PATH_RE = /(["'`])((?:<home>[\\/][^"'`\r\n]+|(?:\/[^"'`\r\n/]+){2,}\/?|[A-Za-z]:\\[^"'`\r\n]+))\1/g;
const POSIX_DIR_SEG = '[^\\s/\'"`),;:<>]+(?: +[^\\s/\'"`),;:<>]+)*';
const POSIX_LEAF_SEG = '[^\\s/\'"`),;:<>]+';
const PATH_END = '(?=$|[\\s\'"`),;:<>])';
const EMBEDDED_POSIX_PATH_RE = new RegExp(
  '(^|[\\s(\'"`=])((?:<home>(?:\\/' + POSIX_DIR_SEG + ')+\\/' + PATH_END + '|<home>(?:\\/' + POSIX_DIR_SEG + ')*\\/' + POSIX_LEAF_SEG + '|(?:\\/' + POSIX_DIR_SEG + ')+\\/' + PATH_END + '|(?:\\/' + POSIX_DIR_SEG + ')+\\/' + POSIX_LEAF_SEG + '))',
  'g',
);
const WIN_DIR_SEG = '[^\\s\\\\\'"`),;:<>]+(?: +[^\\s\\\\\'"`),;:<>]+)*';
const WIN_LEAF_SEG = '[^\\s\\\\\'"`),;:<>]+';
const EMBEDDED_WIN_PATH_RE = new RegExp(
  '(^|[\\s(\'"`=])((?:(?:[A-Za-z]:|<home>)(?:\\\\' + WIN_DIR_SEG + ')+\\\\' + PATH_END + '|(?:[A-Za-z]:|<home>)(?:\\\\' + WIN_DIR_SEG + ')*\\\\' + WIN_LEAF_SEG + '))',
  'g',
);
// eslint-disable-next-line no-control-regex -- intentionally rejects ASCII control characters in remote Goobers inputs
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

class GoobersParityAuthorizationRevokedError extends Error {
  constructor() {
    super('authorization_revoked');
    this.name = 'GoobersParityAuthorizationRevokedError';
  }
}

export interface AnnexGoobersParityDeps {
  isSupportedPlatform: () => Promise<boolean>;
  unsupportedPlatform: () => Promise<RemoteGoobersErrorEnvelope>;
  subscribe: (beforeSubscribe?: () => void) => Promise<void>;
  getState: () => Promise<GoobersConnectionState>;
  validateInstanceRoot: (root: string, beforeRead?: () => void) => Promise<RemoteGoobersRootValidationResult>;
  listRuns: (query: RunListQuery, beforeRead?: () => void) => Promise<RunList | RemoteGoobersErrorEnvelope>;
  connect: (beforeConnect?: () => void) => Promise<GoobersConnectionState | RemoteGoobersErrorEnvelope>;
  disconnect: (beforeDisconnect?: () => void) => Promise<void | RemoteGoobersErrorEnvelope>;
  daemonStart: (beforeSpawn?: () => void) => Promise<RemoteGoobersDaemonStartResult>;
  daemonStop: (beforeSpawn?: () => void) => Promise<RemoteGoobersDaemonStopResult>;
  maxResponseBytes?: number;
  homeDir?: string;
}

function getDefaultDeps(): AnnexGoobersParityDeps {
  return {
    isSupportedPlatform: async () => (await import('./goobers-service')).goobersService.isSupportedPlatform,
    unsupportedPlatform: async () => (await import('./goobers-service')).goobersService.unsupportedPlatform(),
    subscribe: async (beforeSubscribe) => {
      const svc = (await import('./goobers-service')).goobersService;
      beforeSubscribe?.();
      svc.subscribe();
    },
    getState: async () => (await import('./goobers-service')).goobersService.getState(),
    validateInstanceRoot: async (root, beforeRead) => {
      const mod = await import('./goobers-service');
      beforeRead?.();
      return mod.validateInstanceRoot(root);
    },
    listRuns: async (query, beforeRead) => {
      const svc = (await import('./goobers-service')).goobersService;
      beforeRead?.();
      return svc.listRuns(query);
    },
    connect: async (beforeConnect) => {
      const svc = (await import('./goobers-service')).goobersService;
      return beforeConnect ? svc.connect(beforeConnect) : svc.connect();
    },
    disconnect: async (beforeDisconnect) => {
      const svc = (await import('./goobers-service')).goobersService;
      beforeDisconnect?.();
      return svc.disconnect();
    },
    daemonStart: async (beforeSpawn) => {
      const svc = (await import('./goobers-service')).goobersService;
      return beforeSpawn ? svc.daemonStart(beforeSpawn) : svc.daemonStart();
    },
    daemonStop: async (beforeSpawn) => {
      const svc = (await import('./goobers-service')).goobersService;
      return beforeSpawn ? svc.daemonStop(beforeSpawn) : svc.daemonStop();
    },
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const refuse = (status: number, error: string): GoobersParityReply => ({ status, body: { error } });
const revoked = (): GoobersParityReply => refuse(403, 'authorization_revoked');
const outcomeUnknown = (): GoobersParityReply => ({ status: 409, body: { error: 'goobers_write_outcome_unknown', committed: true }, committed: true });

function trimSanitizedPath(clean: string): string {
  if (clean === '<home>' || clean === '<home>/' || clean === '<home>\\') {
    return clean === '<home>' ? '<home>' : '<home>/';
  }
  const trailingSlash = clean.endsWith('/') || clean.endsWith('\\');
  if (clean.startsWith('<home>/') || clean.startsWith('<home>\\')) {
    const rest = clean.slice('<home>'.length).replace(/\\/g, '/').replace(/\/+$/, '');
    const base = path.posix.basename(rest);
    if (!base) return '<home>/';
    return trailingSlash ? `.../${base}/` : `.../${base}`;
  }
  if (!clean.startsWith('~') && (path.isAbsolute(clean) || WINDOWS_ABS_RE.test(clean))) {
    const normalized = clean.replace(/\\/g, '/').replace(/\/+$/, '');
    const base = path.posix.basename(normalized);
    if (!base) return clean;
    return trailingSlash ? `.../${base}/` : `.../${base}`;
  }
  return clean;
}

function createGoobersSanitizer(homeDir: string) {
  const redactor = createDiagRedactor({ homeDir });

  function sanitizeDisplayPath(value: string): string {
    return trimSanitizedPath(redactor.text(value));
  }

  function sanitizeText(text: string): string {
    const clean = redactor.text(text);
    const noQuoted = clean.replace(QUOTED_PATH_RE, (_m, quote: string, abs: string) => `${quote}${trimSanitizedPath(abs)}${quote}`);
    const noPosix = noQuoted.replace(EMBEDDED_POSIX_PATH_RE, (_m, lead: string, abs: string) => `${lead}${trimSanitizedPath(abs)}`);
    return noPosix.replace(EMBEDDED_WIN_PATH_RE, (_m, lead: string, abs: string) => `${lead}${trimSanitizedPath(abs)}`);
  }

  function sanitizeErrorEnvelope(env: RemoteGoobersErrorEnvelope): RemoteGoobersErrorEnvelope {
    return { error: { code: env.error.code, message: sanitizeText(env.error.message) } };
  }

  function sanitizeConnectionState(state: GoobersConnectionState): GoobersConnectionState {
    const daemonAddress = state.daemon.address !== null
      && (path.isAbsolute(state.daemon.address) || WINDOWS_ABS_RE.test(state.daemon.address))
      ? sanitizeDisplayPath(state.daemon.address)
      : state.daemon.address;

    return {
      ...state,
      instanceRoot: state.instanceRoot !== null ? sanitizeDisplayPath(state.instanceRoot) : null,
      daemon: {
        ...state.daemon,
        address: daemonAddress,
      },
      instance: state.instance
        ? {
            ...state.instance,
            instanceRoot: sanitizeDisplayPath(state.instance.instanceRoot),
            warnings: state.instance.warnings.map((w) => ({
              ...w,
              explanation: sanitizeText(w.explanation),
            })),
            ...(state.instance.maintenance && {
              maintenance: {
                ...state.instance.maintenance,
                ...(state.instance.maintenance.errorSummary !== undefined && {
                  errorSummary: sanitizeText(state.instance.maintenance.errorSummary),
                }),
              },
            }),
            ...(state.instance.storageHealth && {
              storageHealth: {
                ...state.instance.storageHealth,
                path: sanitizeDisplayPath(state.instance.storageHealth.path),
              },
            }),
          }
        : null,
      lastError: state.lastError
        ? {
            ...state.lastError,
            message: sanitizeText(state.lastError.message),
            ...(state.lastError.stderr !== undefined && { stderr: sanitizeText(state.lastError.stderr) }),
            ...(state.lastError.logPathHint !== undefined && { logPathHint: sanitizeDisplayPath(state.lastError.logPathHint) }),
          }
        : null,
    };
  }

  function sanitizeRunSummary(run: RunSummary): RunSummary {
    return {
      ...run,
      ...(run.terminalReason !== undefined && { terminalReason: sanitizeText(run.terminalReason) }),
      ...(run.engineFallback && {
        engineFallback: {
          ...run.engineFallback,
          reason: sanitizeText(run.engineFallback.reason),
        },
      }),
      ...(run.operator && {
        operator: {
          ...run.operator,
          ...(run.operator.latestError && {
            latestError: {
              ...run.operator.latestError,
              ...(run.operator.latestError.message !== undefined && { message: sanitizeText(run.operator.latestError.message) }),
            },
          }),
          ...(run.operator.review && {
            review: {
              ...run.operator.review,
              ...(run.operator.review.rationale !== undefined && { rationale: sanitizeText(run.operator.review.rationale) }),
            },
          }),
          potentialBlockers: run.operator.potentialBlockers.map(sanitizeText),
          ...(run.operator.diagnosticsLimitations && {
            diagnosticsLimitations: run.operator.diagnosticsLimitations.map(sanitizeText),
          }),
        },
      }),
    };
  }

  function sanitizeRunList(list: RunList): RunList {
    return {
      ...list,
      runs: list.runs.map(sanitizeRunSummary),
    };
  }

  function sanitizeValidationResult(result: RemoteGoobersRootValidationResult): RemoteGoobersRootValidationResult {
    return {
      ...result,
      ...(result.error && { error: { code: result.error.code, message: sanitizeText(result.error.message) } }),
    };
  }

  return {
    sanitizeText,
    sanitizeErrorEnvelope,
    sanitizeConnectionState,
    sanitizeRunList,
    sanitizeValidationResult,
  };
}

function parseBooleanParam(raw: string): boolean | null {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return null;
}

function parsePositiveLimit(raw: string): number | null {
  if (!/^[1-9][0-9]{0,5}$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1 && n <= GOOBERS_PARITY_MAX_RUNS_LIMIT ? n : null;
}

function parseRunListQueryParams(params: URLSearchParams): RunListQuery | null {
  const query: RunListQuery = {};
  for (const key of params.keys()) {
    if (!GOOBERS_RUN_QUERY_KEYS.has(key) || params.getAll(key).length !== 1) return null;
  }
  for (const [key, raw] of params.entries()) {
    if (key === 'gaggle' || key === 'workflow' || key === 'stage') {
      if (!isValidGoobersSegment(raw)) return null;
      query[key] = raw;
    } else if (key === 'outcome') {
      if (!GOOBERS_OUTCOME_FILTERS.has(raw)) return null;
      query.outcome = raw as RunListQuery['outcome'];
    } else if (key === 'population') {
      if (!GOOBERS_POPULATION_FILTERS.has(raw)) return null;
      query.population = raw as RunListQuery['population'];
    } else if (key === 'phase') {
      if (!GOOBERS_PHASE_FILTERS.has(raw)) return null;
      query.phase = raw as RunListQuery['phase'];
    } else if (key === 'trigger') {
      if (!GOOBERS_TRIGGER_FILTERS.has(raw)) return null;
      query.trigger = raw as RunListQuery['trigger'];
    } else if (key === 'since' || key === 'until') {
      if (!raw || Buffer.byteLength(raw, 'utf8') > GOOBERS_PARITY_MAX_TIMESTAMP_BYTES || CONTROL_CHAR_RE.test(raw)) return null;
      query[key] = raw;
    } else if (key === 'cursor') {
      if (!raw || Buffer.byteLength(raw, 'utf8') > GOOBERS_PARITY_MAX_CURSOR_BYTES || CONTROL_CHAR_RE.test(raw)) return null;
      query.cursor = raw;
    } else if (key === 'limit') {
      const limit = parsePositiveLimit(raw);
      if (limit === null) return null;
      query.limit = limit;
    } else if (key === 'latestPerWorkflow' || key === 'showNoWork' || key === 'orderByActivity') {
      const flag = parseBooleanParam(raw);
      if (flag === null) return null;
      query[key] = flag;
    }
  }
  return query;
}

function isEmptyControlBody(body: unknown): boolean {
  return body === undefined || (isRecord(body) && Object.keys(body).length === 0);
}

export function createAnnexGoobersParityHost(deps: AnnexGoobersParityDeps = getDefaultDeps()) {
  const maxBytes = deps.maxResponseBytes ?? GOOBERS_PARITY_MAX_RESPONSE_BYTES;
  const {
    sanitizeText,
    sanitizeErrorEnvelope,
    sanitizeConnectionState,
    sanitizeRunList,
    sanitizeValidationResult,
  } = createGoobersSanitizer(deps.homeDir ?? os.homedir());
  function cappedOk(body: unknown): GoobersParityReply {
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > maxBytes) return refuse(413, 'response_too_large');
    return { status: 200, body };
  }

  async function getState(authorized: () => boolean): Promise<GoobersParityReply> {
    if (!authorized()) return revoked();
    const supported = await deps.isSupportedPlatform();
    if (!authorized()) return revoked();
    if (!supported) {
      const unsupported = await deps.unsupportedPlatform();
      if (!authorized()) return revoked();
      return cappedOk(sanitizeErrorEnvelope(unsupported));
    }
    const assertAuthorized = () => { if (!authorized()) throw new GoobersParityAuthorizationRevokedError(); };
    try {
      await deps.subscribe(assertAuthorized);
    } catch (err) {
      // telemetry-exempt: revoked authorization maps to 403; unexpected errors rethrow to annex-server.
      if (err instanceof GoobersParityAuthorizationRevokedError) return revoked();
      throw err;
    }
    if (!authorized()) return revoked();
    const state = await deps.getState();
    if (!authorized()) return revoked();
    return cappedOk(sanitizeConnectionState(state));
  }

  async function validateRoot(body: unknown, authorized: () => boolean): Promise<GoobersParityReply> {
    if (!authorized()) return revoked();
    const supported = await deps.isSupportedPlatform();
    if (!authorized()) return revoked();
    if (!supported) {
      const unsupported = await deps.unsupportedPlatform();
      if (!authorized()) return revoked();
      return cappedOk(sanitizeErrorEnvelope(unsupported));
    }
    if (!isRecord(body) || Object.keys(body).some((k) => k !== 'path') || !isValidGoobersRootPathInput(body.path)) {
      return refuse(400, 'invalid_body');
    }
    const assertAuthorized = () => { if (!authorized()) throw new GoobersParityAuthorizationRevokedError(); };
    let result: RemoteGoobersRootValidationResult;
    try {
      result = await deps.validateInstanceRoot(body.path, assertAuthorized);
    } catch (err) {
      // telemetry-exempt: revoked authorization maps to 403; unexpected errors rethrow to annex-server.
      if (err instanceof GoobersParityAuthorizationRevokedError) return revoked();
      throw err;
    }
    if (!authorized()) return revoked();
    return cappedOk(sanitizeValidationResult(result));
  }

  async function listRuns(params: URLSearchParams, authorized: () => boolean): Promise<GoobersParityReply> {
    if (!authorized()) return revoked();
    const supported = await deps.isSupportedPlatform();
    if (!authorized()) return revoked();
    if (!supported) {
      const unsupported = await deps.unsupportedPlatform();
      if (!authorized()) return revoked();
      return cappedOk(sanitizeErrorEnvelope(unsupported));
    }
    const query = parseRunListQueryParams(params);
    if (!query) return refuse(400, 'invalid_query');
    const assertAuthorized = () => { if (!authorized()) throw new GoobersParityAuthorizationRevokedError(); };
    let result: RunList | RemoteGoobersErrorEnvelope;
    try {
      result = await deps.listRuns(query, assertAuthorized);
    } catch (err) {
      // telemetry-exempt: revoked authorization maps to 403; unexpected errors rethrow to annex-server.
      if (err instanceof GoobersParityAuthorizationRevokedError) return revoked();
      throw err;
    }
    if (!authorized()) return revoked();
    if (isRemoteGoobersErrorEnvelope(result)) return cappedOk(sanitizeErrorEnvelope(result));
    return cappedOk(sanitizeRunList(result));
  }

  async function connect(body: unknown, authorized: () => boolean): Promise<GoobersParityReply> {
    if (!authorized()) return revoked();
    if (!isEmptyControlBody(body)) return refuse(400, 'invalid_body');
    const supported = await deps.isSupportedPlatform();
    if (!authorized()) return revoked();
    if (!supported) {
      const unsupported = await deps.unsupportedPlatform();
      if (!authorized()) return revoked();
      return cappedOk(sanitizeErrorEnvelope(unsupported));
    }
    let committed = false;
    const beforeConnect = () => {
      if (!authorized()) throw new GoobersParityAuthorizationRevokedError();
      committed = true;
    };
    try {
      const result = await deps.connect(beforeConnect);
      if (!authorized()) return committed ? outcomeUnknown() : revoked();
      const sanitized = isRemoteGoobersErrorEnvelope(result)
        ? sanitizeErrorEnvelope(result)
        : sanitizeConnectionState(result);
      const reply = cappedOk(sanitized);
      return committed ? { ...reply, committed: true } : reply;
    } catch (err) {
      // telemetry-exempt: admitted connect reports outcome_unknown; pre-connect revocation maps to 403.
      if (committed) return outcomeUnknown();
      if (err instanceof GoobersParityAuthorizationRevokedError) return revoked();
      throw err;
    }
  }

  async function disconnect(body: unknown, authorized: () => boolean): Promise<GoobersParityReply> {
    if (!authorized()) return revoked();
    if (!isEmptyControlBody(body)) return refuse(400, 'invalid_body');
    const supported = await deps.isSupportedPlatform();
    if (!authorized()) return revoked();
    if (!supported) {
      const unsupported = await deps.unsupportedPlatform();
      if (!authorized()) return revoked();
      return cappedOk(sanitizeErrorEnvelope(unsupported));
    }
    let committed = false;
    const beforeDisconnect = () => {
      if (!authorized()) throw new GoobersParityAuthorizationRevokedError();
      committed = true;
    };
    try {
      const result = await deps.disconnect(beforeDisconnect);
      if (isRemoteGoobersErrorEnvelope(result)) {
        if (!authorized()) return revoked();
        return cappedOk(sanitizeErrorEnvelope(result));
      }
      if (!authorized()) return committed ? outcomeUnknown() : revoked();
      const reply = cappedOk({ ok: true as const });
      return committed ? { ...reply, committed: true } : reply;
    } catch (err) {
      // telemetry-exempt: admitted disconnect reports outcome_unknown; pre-disconnect revocation maps to 403.
      if (committed) return outcomeUnknown();
      if (err instanceof GoobersParityAuthorizationRevokedError) return revoked();
      throw err;
    }
  }

  async function daemonStart(body: unknown, authorized: () => boolean): Promise<GoobersParityReply> {
    if (!authorized()) return revoked();
    if (!isEmptyControlBody(body)) return refuse(400, 'invalid_body');
    const supported = await deps.isSupportedPlatform();
    if (!authorized()) return revoked();
    if (!supported) {
      const unsupported = await deps.unsupportedPlatform();
      if (!authorized()) return revoked();
      return cappedOk(sanitizeErrorEnvelope(unsupported));
    }
    let committed = false;
    const beforeSpawn = () => {
      if (!authorized()) throw new GoobersParityAuthorizationRevokedError();
      committed = true;
    };
    try {
      const result = await deps.daemonStart(beforeSpawn);
      if (!authorized()) return committed ? outcomeUnknown() : revoked();
      const sanitized: RemoteGoobersDaemonStartResult = {
        ...result,
        ...(result.error !== undefined && { error: sanitizeText(result.error) }),
      };
      const reply = cappedOk(sanitized);
      return committed ? { ...reply, committed: true } : reply;
    } catch (err) {
      // telemetry-exempt: admitted daemon spawn reports outcome_unknown; pre-spawn revocation maps to 403.
      if (committed) return outcomeUnknown();
      if (err instanceof GoobersParityAuthorizationRevokedError) return revoked();
      throw err;
    }
  }

  async function daemonStop(body: unknown, authorized: () => boolean): Promise<GoobersParityReply> {
    if (!authorized()) return revoked();
    if (!isEmptyControlBody(body)) return refuse(400, 'invalid_body');
    const supported = await deps.isSupportedPlatform();
    if (!authorized()) return revoked();
    if (!supported) {
      const unsupported = await deps.unsupportedPlatform();
      if (!authorized()) return revoked();
      return cappedOk(sanitizeErrorEnvelope(unsupported));
    }
    let committed = false;
    const beforeSpawn = () => {
      if (!authorized()) throw new GoobersParityAuthorizationRevokedError();
      committed = true;
    };
    try {
      const result = await deps.daemonStop(beforeSpawn);
      if (!authorized()) return committed ? outcomeUnknown() : revoked();
      const sanitized: RemoteGoobersDaemonStopResult = {
        ...result,
        ...(result.error !== undefined && { error: sanitizeText(result.error) }),
      };
      const reply = cappedOk(sanitized);
      return committed ? { ...reply, committed: true } : reply;
    } catch (err) {
      // telemetry-exempt: admitted daemon stop reports outcome_unknown; pre-spawn revocation maps to 403.
      if (committed) return outcomeUnknown();
      if (err instanceof GoobersParityAuthorizationRevokedError) return revoked();
      throw err;
    }
  }

  return {
    getState,
    validateRoot,
    listRuns,
    connect,
    disconnect,
    daemonStart,
    daemonStop,
  };
}

export function createDefaultAnnexGoobersParityHost() {
  return createAnnexGoobersParityHost(getDefaultDeps());
}
