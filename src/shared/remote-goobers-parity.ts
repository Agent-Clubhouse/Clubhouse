/**
 * Shared route paths, validators, caps and response shapes for Goobers
 * instance remote parity (#4685).
 */
import type { RunList } from './goobers-api-types';
import type { GoobersConnectionState, RunListQuery } from './goobers-types';

export const GOOBERS_PARITY_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const GOOBERS_PARITY_MAX_ROOT_PATH_BYTES = 4096;
/** Covers worst-case 6x JSON escaping (\u00xx) of GOOBERS_PARITY_MAX_ROOT_PATH_BYTES plus envelope headroom. */
export const GOOBERS_PARITY_VALIDATE_BODY_MAX_BYTES = 32 * 1024;
export const GOOBERS_PARITY_CONTROL_BODY_MAX_BYTES = 4 * 1024;
export const GOOBERS_PARITY_MAX_RUNS_LIMIT = 500;
export const GOOBERS_PARITY_MAX_SEGMENT_BYTES = 256;
export const GOOBERS_PARITY_MAX_TIMESTAMP_BYTES = 128;
export const GOOBERS_PARITY_MAX_CURSOR_BYTES = 512;

export const GOOBERS_PARITY_STATE_PATH = '/api/v1/goobers/state';
export const GOOBERS_PARITY_VALIDATE_ROOT_PATH = '/api/v1/goobers/validate-root';
export const GOOBERS_PARITY_RUNS_PATH = '/api/v1/goobers/runs';
export const GOOBERS_PARITY_CONNECT_PATH = '/api/v1/goobers/connect';
export const GOOBERS_PARITY_DISCONNECT_PATH = '/api/v1/goobers/disconnect';
export const GOOBERS_PARITY_DAEMON_START_PATH = '/api/v1/goobers/daemon/start';
export const GOOBERS_PARITY_DAEMON_STOP_PATH = '/api/v1/goobers/daemon/stop';

export interface RemoteGoobersErrorEnvelope {
  error: { code: string; message: string };
}

export interface RemoteGoobersRootValidationResult {
  ok: boolean;
  instanceId?: string;
  error?: { code: string; message: string };
}

export interface RemoteGoobersDaemonStartResult {
  ok: boolean;
  error?: string;
  holderKind?: 'daemon' | 'manual';
  outcome?: 'unknown';
}

export interface RemoteGoobersDaemonStopResult {
  ok: boolean;
  error?: string;
  alreadyStopped?: boolean;
}

export type RemoteGoobersStateResponse = GoobersConnectionState | RemoteGoobersErrorEnvelope;
export type RemoteGoobersValidateRootResponse = RemoteGoobersRootValidationResult | RemoteGoobersErrorEnvelope;
export type RemoteGoobersConnectResponse = GoobersConnectionState | RemoteGoobersErrorEnvelope;
export type RemoteGoobersDisconnectResponse = { ok: true } | RemoteGoobersErrorEnvelope;
export type RemoteGoobersListRunsResponse = RunList | RemoteGoobersErrorEnvelope;
export type RemoteGoobersDaemonStartResponse = RemoteGoobersDaemonStartResult | RemoteGoobersErrorEnvelope;
export type RemoteGoobersDaemonStopResponse = RemoteGoobersDaemonStopResult | RemoteGoobersErrorEnvelope;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
// eslint-disable-next-line no-control-regex -- intentionally rejects ASCII control characters in Goobers path and query validators
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const UNC_OR_DEVICE_RE = /^[\\/]{2}/;
const utf8Bytes = (value: string): number => new TextEncoder().encode(value).byteLength;

export const GOOBERS_RUN_QUERY_KEYS = new Set([
  'gaggle', 'workflow', 'stage', 'outcome', 'population', 'phase', 'trigger',
  'since', 'until', 'cursor', 'limit', 'latestPerWorkflow', 'showNoWork', 'orderByActivity',
]);
export const GOOBERS_OUTCOME_FILTERS = new Set(['finished', 'terminal', 'success', 'failure', 'other']);
export const GOOBERS_POPULATION_FILTERS = new Set(['active', 'completed', 'all']);
export const GOOBERS_PHASE_FILTERS = new Set(['running', 'completed', 'failed', 'aborted', 'escalated']);
export const GOOBERS_TRIGGER_FILTERS = new Set(['manual', 'schedule', 'signal', 'item']);

export function isValidGoobersSegment(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && utf8Bytes(value) <= GOOBERS_PARITY_MAX_SEGMENT_BYTES
    && !CONTROL_CHAR_RE.test(value)
    && !value.includes('..')
    && !value.includes('/')
    && !value.includes('\\');
}

export function isValidGoobersRootPathInput(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (utf8Bytes(value) > GOOBERS_PARITY_MAX_ROOT_PATH_BYTES) return false;
  if (CONTROL_CHAR_RE.test(value) || UNC_OR_DEVICE_RE.test(value)) return false;
  return value.startsWith('/') || WINDOWS_ABS_RE.test(value);
}

export function isValidGoobersRunListQuery(value: unknown): value is RunListQuery {
  if (!isRecord(value)) return false;
  for (const [key, raw] of Object.entries(value)) {
    if (!GOOBERS_RUN_QUERY_KEYS.has(key)) return false;
    if (raw === undefined) continue;
    if (key === 'gaggle' || key === 'workflow' || key === 'stage') {
      if (!isValidGoobersSegment(raw)) return false;
    } else if (key === 'outcome') {
      if (typeof raw !== 'string' || !GOOBERS_OUTCOME_FILTERS.has(raw)) return false;
    } else if (key === 'population') {
      if (typeof raw !== 'string' || !GOOBERS_POPULATION_FILTERS.has(raw)) return false;
    } else if (key === 'phase') {
      if (typeof raw !== 'string' || !GOOBERS_PHASE_FILTERS.has(raw)) return false;
    } else if (key === 'trigger') {
      if (typeof raw !== 'string' || !GOOBERS_TRIGGER_FILTERS.has(raw)) return false;
    } else if (key === 'since' || key === 'until') {
      if (typeof raw !== 'string' || raw.length === 0 || utf8Bytes(raw) > GOOBERS_PARITY_MAX_TIMESTAMP_BYTES || CONTROL_CHAR_RE.test(raw)) return false;
    } else if (key === 'cursor') {
      if (typeof raw !== 'string' || raw.length === 0 || utf8Bytes(raw) > GOOBERS_PARITY_MAX_CURSOR_BYTES || CONTROL_CHAR_RE.test(raw)) return false;
    } else if (key === 'limit') {
      if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1 || raw > GOOBERS_PARITY_MAX_RUNS_LIMIT) return false;
    } else if (key === 'latestPerWorkflow' || key === 'showNoWork' || key === 'orderByActivity') {
      if (typeof raw !== 'boolean') return false;
    }
  }
  return true;
}

export function goobersParityRunsPath(query?: RunListQuery): string {
  if (!query) return GOOBERS_PARITY_RUNS_PATH;
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    qs.set(key, String(value));
  }
  const encoded = qs.toString();
  return `${GOOBERS_PARITY_RUNS_PATH}${encoded ? `?${encoded}` : ''}`;
}

export function isRemoteGoobersErrorEnvelope(value: unknown): value is RemoteGoobersErrorEnvelope {
  return isRecord(value)
    && isRecord(value.error)
    && typeof value.error.code === 'string'
    && typeof value.error.message === 'string';
}

const VALID_CONNECTIONS = new Set(['idle', 'connecting', 'connected', 'degraded', 'error']);
const VALID_STREAMS = new Set(['live', 'reconnecting', 'polling', 'unavailable']);
const VALID_DAEMON_STATES = new Set(['running', 'not-running', 'starting', 'stopping', 'unknown']);

export function isRemoteGoobersConnectionState(value: unknown): value is GoobersConnectionState {
  if (!isRecord(value)) return false;
  if (typeof value.configured !== 'boolean') return false;
  if (value.instanceRoot !== null && typeof value.instanceRoot !== 'string') return false;
  if (value.rootIdentity !== null && typeof value.rootIdentity !== 'string') return false;
  if (!isRecord(value.daemon) || typeof value.daemon.state !== 'string' || !VALID_DAEMON_STATES.has(value.daemon.state)) return false;
  if (typeof value.daemon.draining !== 'boolean') return false;
  if (typeof value.connection !== 'string' || !VALID_CONNECTIONS.has(value.connection)) return false;
  if (typeof value.stream !== 'string' || !VALID_STREAMS.has(value.stream)) return false;
  if (typeof value.apiCompatible !== 'boolean') return false;
  if (typeof value.lastUpdatedAt !== 'string') return false;
  return true;
}

export function isRemoteGoobersStateResponse(value: unknown): value is RemoteGoobersStateResponse {
  return isRemoteGoobersErrorEnvelope(value) || isRemoteGoobersConnectionState(value);
}

export function isRemoteGoobersValidateRootResponse(value: unknown): value is RemoteGoobersValidateRootResponse {
  if (isRemoteGoobersErrorEnvelope(value)) return true;
  if (!isRecord(value) || typeof value.ok !== 'boolean') return false;
  if (value.instanceId !== undefined && typeof value.instanceId !== 'string') return false;
  if (value.error !== undefined && (!isRecord(value.error) || typeof value.error.code !== 'string' || typeof value.error.message !== 'string')) return false;
  return true;
}

export function isRemoteGoobersDisconnectResponse(value: unknown): value is RemoteGoobersDisconnectResponse {
  if (isRemoteGoobersErrorEnvelope(value)) return true;
  return isRecord(value) && value.ok === true;
}

export function isRemoteGoobersListRunsResponse(value: unknown): value is RemoteGoobersListRunsResponse {
  if (isRemoteGoobersErrorEnvelope(value)) return true;
  if (!isRecord(value) || !Array.isArray(value.runs)) return false;
  if (value.nextCursor !== undefined && typeof value.nextCursor !== 'string') return false;
  return true;
}

export function isRemoteGoobersDaemonStartResponse(value: unknown): value is RemoteGoobersDaemonStartResponse {
  if (isRemoteGoobersErrorEnvelope(value)) return true;
  if (!isRecord(value) || typeof value.ok !== 'boolean') return false;
  if (value.error !== undefined && typeof value.error !== 'string') return false;
  if (value.holderKind !== undefined && value.holderKind !== 'daemon' && value.holderKind !== 'manual') return false;
  if (value.outcome !== undefined && value.outcome !== 'unknown') return false;
  return true;
}

export function isRemoteGoobersDaemonStopResponse(value: unknown): value is RemoteGoobersDaemonStopResponse {
  if (isRemoteGoobersErrorEnvelope(value)) return true;
  if (!isRecord(value) || typeof value.ok !== 'boolean') return false;
  if (value.error !== undefined && typeof value.error !== 'string') return false;
  if (value.alreadyStopped !== undefined && typeof value.alreadyStopped !== 'boolean') return false;
  return true;
}
