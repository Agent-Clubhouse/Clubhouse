/**
 * Host read/write handlers for remote telemetry settings parity (#4665):
 * - GET  /api/v1/app/telemetry/status
 * - GET  /api/v1/app/telemetry/preview
 * - POST /api/v1/app/telemetry/filter
 * - POST /api/v1/app/telemetry/advanced
 * - POST /api/v1/app/telemetry/test
 * - POST /api/v1/app/telemetry/reset-id
 * - POST /api/v1/app/telemetry/clear-offline
 * - POST /api/v1/app/telemetry/delete-local-data
 * - POST /api/v1/app/telemetry/resume
 * - GET  /api/v1/app/telemetry/destinations/:id/backfill/offer
 * - GET  /api/v1/app/telemetry/destinations/:id/backfill/status
 * - POST /api/v1/app/telemetry/destinations/:id/backfill/cancel
 * - POST /api/v1/app/telemetry/destinations/:id/backfill/dismiss
 *
 * Security invariants:
 * - Endpoints, headers, credentials, key fragments, hash salts, and host file
 *   paths never leave the host; configuration state is projected as booleans.
 * - Local JSONL diagnostics are never exported or read here; preview returns
 *   only the post-redaction ring buffer of already-exported items.
 * - Credential-bearing destination changes (`save-azure`, `clear-azure`,
 *   `save-otlp`, `clear-otlp`) and bulk historical backfill starts
 *   (`backfill-start`) remain `legacy-unclassified` pending maintainer decisions.
 */
import { TELEMETRY_LEVELS, type TelemetryLevel } from '../../shared/telemetry/attributes';
import {
  TELEMETRY_FILTER_PRESETS,
  type BackfillOffer,
  type BackfillStatus,
  type OtlpTemporality,
  type TelemetryActionResult,
  type TelemetryDestinationKind,
  type TelemetryFilterPreset,
  type TelemetryPreviewItem,
  type TelemetryStatus,
  type TelemetryTestReport,
} from '../../shared/telemetry/settings-types';
import {
  isValidTelemetryDestinationKind,
  type RemoteTelemetryActionResult,
  type RemoteTelemetryDestinationStatus,
  type RemoteTelemetryStatus,
} from '../../shared/remote-telemetry-parity';
import * as backfill from '../telemetry/backfill';
import * as control from '../telemetry/control';
import { redactSecretValues } from '../telemetry/diag-redaction';
import { PREVIEW_CAPACITY } from '../telemetry/preview-tee';
import type { SettingsCommitPrecondition } from './settings-store';

export interface TelemetryParityReply {
  status: number;
  body: unknown;
  /** Set when a mutation has already committed on the host so post-run auth rechecks return 409 committed instead of 403. */
  committed?: boolean;
}

export const TELEMETRY_PARITY_WRITE_MAX_BYTES = 16 * 1024;
export const MAX_TELEMETRY_PREVIEW_ITEMS = PREVIEW_CAPACITY;
export const MAX_TELEMETRY_PREVIEW_BYTES = 256 * 1024;
const MAX_MESSAGE_CHARS = 240;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SAFE_REASON_CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CONNECTION_STRING_FIELD_RE = /(?:InstrumentationKey|IngestionEndpoint|LiveEndpoint|ApplicationId)=[^;\s,)'"]+/gi;
const URL_RE = /https?:\/\/[^\s,);'"]+/gi;
const HOST_PATH_RE = /(?:[A-Za-z]:\\|\/(?:Users|home|var|tmp|private|etc|opt|Library|mnt|Volumes|root|srv|usr|proc|sys)\/)[^\s,);'"]+/gi;

export interface AnnexTelemetryParityDeps {
  getStatus: () => Promise<TelemetryStatus>;
  setFilter: (
    destinationId: string,
    level: TelemetryLevel,
    preset: TelemetryFilterPreset,
    precondition?: SettingsCommitPrecondition,
  ) => Promise<TelemetryActionResult>;
  setAdvanced: (
    input: control.AdvancedInput,
    precondition?: SettingsCommitPrecondition,
  ) => Promise<TelemetryActionResult>;
  sendTest: (destinationId: string, precondition?: () => void) => Promise<TelemetryTestReport>;
  getPreview: () => TelemetryPreviewItem[];
  resetInstallId: (precondition?: SettingsCommitPrecondition) => Promise<TelemetryActionResult>;
  clearOfflineQueue: (precondition?: () => void) => Promise<TelemetryActionResult>;
  deleteLocalData: (precondition?: SettingsCommitPrecondition) => Promise<TelemetryActionResult>;
  resumeExport: (preconditions?: control.TelemetryResumePreconditions) => Promise<TelemetryActionResult>;
  getBackfillOffer: (destinationId: string) => Promise<BackfillOffer | null>;
  getBackfillStatus: (destinationId: string) => BackfillStatus | null;
  cancelBackfill: (destinationId: string) => void;
  dismissBackfill: (destinationId: string) => void;
  broadcastSnapshotRefresh: () => void;
}

class RevokedBeforeCommitError extends Error {
  constructor() {
    super('authorization_revoked');
  }
}

const refuse = (status: number, error: string): TelemetryParityReply => ({ status, body: { error } });
const revoked = (): TelemetryParityReply => refuse(403, 'authorization_revoked');
const committedAfterRevoke = (): TelemetryParityReply => ({
  status: 409,
  body: { error: 'authorization_revoked_after_commit', committed: true },
  committed: true,
});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyBodyKeys(body: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(body).every((k) => allowed.has(k) && !FORBIDDEN_KEYS.has(k));
}

function isEmptyBody(rawBody: unknown): boolean {
  return rawBody === undefined || (isPlainRecord(rawBody) && Object.keys(rawBody).length === 0);
}

function decodeDestinationKind(raw: string): TelemetryDestinationKind | null {
  try {
    const decoded = decodeURIComponent(raw);
    return isValidTelemetryDestinationKind(decoded) ? decoded : null;
  } catch {
    // telemetry-exempt: malformed percent-encoding maps to 400 invalid_id
    return null;
  }
}

/** Redacts secrets, connection string fields, URLs, and host filesystem paths from telemetry messages. */
export function redactTelemetryText(raw: string): string {
  const redacted = redactSecretValues(raw)
    .replace(CONNECTION_STRING_FIELD_RE, '[redacted]')
    .replace(URL_RE, '[redacted-url]')
    .replace(HOST_PATH_RE, '[redacted-path]');
  return redacted.length > MAX_MESSAGE_CHARS ? `${redacted.slice(0, MAX_MESSAGE_CHARS - 1)}…` : redacted;
}

/** Projects TelemetryStatus to a redacted remote view without endpoints, headers, key fragments, or host paths. */
export function projectTelemetryStatus(raw: TelemetryStatus): RemoteTelemetryStatus {
  const destinations: RemoteTelemetryDestinationStatus[] = (Array.isArray(raw.destinations) ? raw.destinations : [])
    .filter((d) => isValidTelemetryDestinationKind(d.kind))
    .map((d) => ({
      id: d.kind,
      kind: d.kind,
      label: typeof d.label === 'string' ? d.label.slice(0, 128) : d.kind,
      enabled: d.enabled === true,
      level: TELEMETRY_LEVELS.includes(d.level) ? d.level : 'standard',
      preset: TELEMETRY_FILTER_PRESETS.includes(d.preset) ? d.preset : 'all',
      configured: d.configured === true,
      active: d.active === true,
      health: {
        state: d.health?.state ?? 'off',
        ...(typeof d.health?.lastSuccessAt === 'number' && Number.isFinite(d.health.lastSuccessAt)
          ? { lastSuccessAt: d.health.lastSuccessAt }
          : {}),
        ...(typeof d.health?.lastFailureAt === 'number' && Number.isFinite(d.health.lastFailureAt)
          ? { lastFailureAt: d.health.lastFailureAt }
          : {}),
        ...(typeof d.health?.message === 'string' && d.health.message.length > 0
          ? { message: redactTelemetryText(d.health.message) }
          : {}),
      },
      offlineQueue: d.offlineQueue === true,
      ...(d.kind === 'framebriar' && typeof d.userOff === 'boolean' ? { userOff: d.userOff } : {}),
    }));

  return {
    exportPaused: raw.exportPaused === true,
    enabled: raw.enabled === true,
    running: raw.running === true,
    destinations,
    sampleRate: typeof raw.sampleRate === 'number' && Number.isFinite(raw.sampleRate) ? raw.sampleRate : 1,
    azure: { configured: raw.azure?.configured === true },
    otlp: {
      configured: raw.otlp?.configured === true,
      temporality: raw.otlp?.temporality === 'delta' ? 'delta' : 'cumulative',
    },
    ...(typeof raw.installId === 'string' && raw.installId.length > 0 ? { installId: raw.installId.slice(0, 128) } : {}),
    consentAccepted: raw.consentAccepted === true,
    secureStorage: raw.secureStorage === 'available' || raw.secureStorage === 'weak' ? raw.secureStorage : 'unavailable',
    weakStorageAccepted: raw.weakStorageAccepted === true,
    offlineItems: typeof raw.offlineItems === 'number' && Number.isSafeInteger(raw.offlineItems) && raw.offlineItems >= 0
      ? raw.offlineItems
      : 0,
    ...(typeof raw.lastError === 'string' && raw.lastError.length > 0 ? { lastError: redactTelemetryText(raw.lastError) } : {}),
  };
}

function projectActionResult(raw: TelemetryActionResult): RemoteTelemetryActionResult {
  const status = projectTelemetryStatus(raw.status);
  if (raw.ok === true) return { ok: true, status };
  return {
    ok: false,
    reason: typeof raw.reason === 'string' && SAFE_REASON_CODE_RE.test(raw.reason) ? raw.reason : 'action_failed',
    message: redactTelemetryText(typeof raw.message === 'string' ? raw.message : 'Telemetry action failed.'),
    status,
  };
}

function projectPreviewItem(raw: TelemetryPreviewItem): TelemetryPreviewItem | null {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.signal !== 'traces' && raw.signal !== 'metrics' && raw.signal !== 'logs') return null;
  if (typeof raw.name !== 'string' || typeof raw.time !== 'number' || !Number.isFinite(raw.time)) return null;
  const attributes: Record<string, string | number | boolean> = {};
  if (raw.attributes && typeof raw.attributes === 'object' && !Array.isArray(raw.attributes)) {
    for (const [key, val] of Object.entries(raw.attributes)) {
      if (FORBIDDEN_KEYS.has(key) || key.length > 128) continue;
      if (typeof val === 'string') {
        attributes[key] = redactTelemetryText(val);
      } else if (typeof val === 'number' && Number.isFinite(val)) {
        attributes[key] = val;
      } else if (typeof val === 'boolean') {
        attributes[key] = val;
      }
    }
  }
  return {
    signal: raw.signal,
    ...(isValidTelemetryDestinationKind(raw.destination) ? { destination: raw.destination } : {}),
    name: redactTelemetryText(raw.name),
    time: raw.time,
    attributes,
    ...(typeof raw.value === 'number' && Number.isFinite(raw.value) ? { value: raw.value } : {}),
  };
}

function projectPreviewItems(raw: TelemetryPreviewItem[]): { items: TelemetryPreviewItem[]; truncated: boolean } {
  const items: TelemetryPreviewItem[] = [];
  let bytes = 2; // []
  let truncated = false;
  for (const entry of Array.isArray(raw) ? raw : []) {
    const projected = projectPreviewItem(entry);
    if (!projected) continue;
    const entryBytes = Buffer.byteLength(JSON.stringify(projected), 'utf8') + 1;
    if (items.length >= MAX_TELEMETRY_PREVIEW_ITEMS || bytes + entryBytes > MAX_TELEMETRY_PREVIEW_BYTES) {
      truncated = true;
      break;
    }
    items.push(projected);
    bytes += entryBytes;
  }
  return { items, truncated };
}

function projectTestReport(raw: TelemetryTestReport): TelemetryTestReport {
  return {
    ok: raw.ok === true,
    ...(typeof raw.latencyMs === 'number' && Number.isFinite(raw.latencyMs) ? { latencyMs: raw.latencyMs } : {}),
    ...(typeof raw.httpStatus === 'number' && Number.isSafeInteger(raw.httpStatus) ? { httpStatus: raw.httpStatus } : {}),
    message: redactTelemetryText(typeof raw.message === 'string' ? raw.message : (raw.ok ? 'Accepted' : 'Export failed.')),
  };
}

function projectBackfillOffer(raw: BackfillOffer | null): BackfillOffer | null {
  if (!raw || !isValidTelemetryDestinationKind(raw.destinationId)) return null;
  return {
    destinationId: raw.destinationId,
    until: raw.until,
    oldest: raw.oldest,
    days: raw.days,
    bytes: raw.bytes,
    ...(raw.resuming === true ? { resuming: true } : {}),
  };
}

function projectBackfillStatus(raw: BackfillStatus | null): BackfillStatus | null {
  if (!raw || !isValidTelemetryDestinationKind(raw.destinationId)) return null;
  const state = raw.state === 'running' || raw.state === 'done' || raw.state === 'failed' || raw.state === 'cancelled'
    ? raw.state
    : 'failed';
  const reason = typeof raw.reason === 'string'
    ? (SAFE_REASON_CODE_RE.test(raw.reason) ? raw.reason : 'unknown')
    : undefined;
  return {
    destinationId: raw.destinationId,
    state,
    spans: raw.spans,
    logs: raw.logs,
    metricPoints: raw.metricPoints,
    filtered: raw.filtered,
    runsDone: raw.runsDone,
    runsTotal: raw.runsTotal,
    ...(reason !== undefined ? { reason } : {}),
  };
}

function makeSettingsPrecondition(authorized: () => boolean, onCommitted: () => void): SettingsCommitPrecondition {
  return {
    prepare: async () => {
      if (!authorized()) throw new RevokedBeforeCommitError();
    },
    check: () => {
      if (!authorized()) throw new RevokedBeforeCommitError();
    },
    atomicCommitted: () => {
      onCommitted();
    },
  };
}

export function createAnnexTelemetryParityHost(deps: AnnexTelemetryParityDeps) {
  async function readStatus(authorized: () => boolean): Promise<TelemetryParityReply> {
    if (!authorized()) return revoked();
    const raw = await deps.getStatus();
    if (!authorized()) return revoked();
    return { status: 200, body: { status: projectTelemetryStatus(raw) } };
  }

  async function readPreview(authorized: () => boolean): Promise<TelemetryParityReply> {
    if (!authorized()) return revoked();
    const raw = deps.getPreview();
    if (!authorized()) return revoked();
    const { items, truncated } = projectPreviewItems(raw);
    return { status: 200, body: truncated ? { items, truncated: true } : { items } };
  }

  async function runSettingsAction(
    authorized: () => boolean,
    run: (precondition: SettingsCommitPrecondition) => Promise<TelemetryActionResult>,
  ): Promise<TelemetryParityReply> {
    if (!authorized()) return revoked();
    let committed = false;
    const precondition = makeSettingsPrecondition(authorized, () => { committed = true; });
    let result: TelemetryActionResult;
    try {
      result = await run(precondition);
    } catch (err) {
      if (err instanceof RevokedBeforeCommitError && !committed) return revoked();
      if (committed) {
        deps.broadcastSnapshotRefresh();
        if (!authorized()) return committedAfterRevoke();
      }
      throw err;
    }
    if (result.ok === true) committed = true;
    if (committed) deps.broadcastSnapshotRefresh();
    if (!authorized()) return committed ? committedAfterRevoke() : revoked();
    return { status: 200, body: projectActionResult(result), ...(committed ? { committed: true } : {}) };
  }

  async function setFilter(rawBody: unknown, authorized: () => boolean): Promise<TelemetryParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['destination', 'level', 'preset']))) {
      return refuse(400, 'invalid_body');
    }
    const { destination, level, preset } = rawBody;
    if (!isValidTelemetryDestinationKind(destination)) return refuse(400, 'invalid_body');
    if (typeof level !== 'string' || !TELEMETRY_LEVELS.includes(level as TelemetryLevel)) return refuse(400, 'invalid_body');
    if (typeof preset !== 'string' || !TELEMETRY_FILTER_PRESETS.includes(preset as TelemetryFilterPreset)) {
      return refuse(400, 'invalid_body');
    }
    return runSettingsAction(authorized, (precondition) =>
      deps.setFilter(destination, level as TelemetryLevel, preset as TelemetryFilterPreset, precondition),
    );
  }

  async function setAdvanced(rawBody: unknown, authorized: () => boolean): Promise<TelemetryParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['sampleRate', 'otlpTemporality']))) {
      return refuse(400, 'invalid_body');
    }
    const keys = Object.keys(rawBody);
    if (keys.length === 0) return refuse(400, 'invalid_body');
    const input: control.AdvancedInput = {};
    if ('sampleRate' in rawBody) {
      if (typeof rawBody.sampleRate !== 'number' || !Number.isFinite(rawBody.sampleRate)
        || rawBody.sampleRate <= 0 || rawBody.sampleRate > 1) {
        return refuse(400, 'invalid_body');
      }
      input.sampleRate = rawBody.sampleRate;
    }
    if ('otlpTemporality' in rawBody) {
      if (rawBody.otlpTemporality !== 'cumulative' && rawBody.otlpTemporality !== 'delta') {
        return refuse(400, 'invalid_body');
      }
      input.otlpTemporality = rawBody.otlpTemporality as OtlpTemporality;
    }
    return runSettingsAction(authorized, (precondition) => deps.setAdvanced(input, precondition));
  }

  async function sendTest(rawBody: unknown, authorized: () => boolean): Promise<TelemetryParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['destination']))) {
      return refuse(400, 'invalid_body');
    }
    if (!isValidTelemetryDestinationKind(rawBody.destination)) return refuse(400, 'invalid_body');
    let report: TelemetryTestReport;
    try {
      report = await deps.sendTest(rawBody.destination, () => {
        if (!authorized()) throw new RevokedBeforeCommitError();
      });
    } catch (err) {
      if (err instanceof RevokedBeforeCommitError) return revoked();
      throw err;
    }
    const committed = report.ok === true;
    if (!authorized()) return committed ? committedAfterRevoke() : revoked();
    return { status: 200, body: projectTestReport(report), ...(committed ? { committed: true } : {}) };
  }

  async function resetInstallId(rawBody: unknown, authorized: () => boolean): Promise<TelemetryParityReply> {
    if (!authorized()) return revoked();
    if (!isEmptyBody(rawBody)) return refuse(400, 'invalid_body');
    return runSettingsAction(authorized, (precondition) => deps.resetInstallId(precondition));
  }

  async function clearOfflineQueue(rawBody: unknown, authorized: () => boolean): Promise<TelemetryParityReply> {
    if (!authorized()) return revoked();
    if (!isEmptyBody(rawBody)) return refuse(400, 'invalid_body');
    let result: TelemetryActionResult;
    try {
      result = await deps.clearOfflineQueue(() => {
        if (!authorized()) throw new RevokedBeforeCommitError();
      });
    } catch (err) {
      if (err instanceof RevokedBeforeCommitError) return revoked();
      throw err;
    }
    const committed = result.ok === true;
    if (committed) deps.broadcastSnapshotRefresh();
    if (!authorized()) return committed ? committedAfterRevoke() : revoked();
    return { status: 200, body: projectActionResult(result), ...(committed ? { committed: true } : {}) };
  }

  async function deleteLocalData(rawBody: unknown, authorized: () => boolean): Promise<TelemetryParityReply> {
    if (!authorized()) return revoked();
    if (!isEmptyBody(rawBody)) return refuse(400, 'invalid_body');
    return runSettingsAction(authorized, (precondition) => deps.deleteLocalData(precondition));
  }

  async function resumeExport(rawBody: unknown, authorized: () => boolean): Promise<TelemetryParityReply> {
    if (!authorized()) return revoked();
    if (!isEmptyBody(rawBody)) return refuse(400, 'invalid_body');
    let committed = false;
    const optIn = makeSettingsPrecondition(authorized, () => { committed = true; });
    let result: TelemetryActionResult;
    try {
      result = await deps.resumeExport({
        optIn,
        isPreconditionError: (err) => err instanceof RevokedBeforeCommitError,
        onCommitted: () => { committed = true; },
      });
    } catch (err) {
      if (err instanceof RevokedBeforeCommitError && !committed) return revoked();
      if (committed) {
        deps.broadcastSnapshotRefresh();
        if (!authorized()) return committedAfterRevoke();
      }
      throw err;
    }
    if (committed) deps.broadcastSnapshotRefresh();
    if (!authorized()) return committed ? committedAfterRevoke() : revoked();
    return { status: 200, body: projectActionResult(result), ...(committed ? { committed: true } : {}) };
  }

  async function readBackfillOffer(destinationRaw: string, authorized: () => boolean): Promise<TelemetryParityReply> {
    if (!authorized()) return revoked();
    const destination = decodeDestinationKind(destinationRaw);
    if (!destination) return refuse(400, 'invalid_id');
    const offer = await deps.getBackfillOffer(destination);
    if (!authorized()) return revoked();
    return { status: 200, body: { offer: projectBackfillOffer(offer) } };
  }

  async function readBackfillStatus(destinationRaw: string, authorized: () => boolean): Promise<TelemetryParityReply> {
    if (!authorized()) return revoked();
    const destination = decodeDestinationKind(destinationRaw);
    if (!destination) return refuse(400, 'invalid_id');
    const status = deps.getBackfillStatus(destination);
    if (!authorized()) return revoked();
    return { status: 200, body: { status: projectBackfillStatus(status) } };
  }

  async function cancelBackfill(destinationRaw: string, rawBody: unknown, authorized: () => boolean): Promise<TelemetryParityReply> {
    if (!authorized()) return revoked();
    const destination = decodeDestinationKind(destinationRaw);
    if (!destination) return refuse(400, 'invalid_id');
    if (!isEmptyBody(rawBody)) return refuse(400, 'invalid_body');
    if (!authorized()) return revoked();
    deps.cancelBackfill(destination);
    if (!authorized()) return committedAfterRevoke();
    return { status: 200, body: { ok: true }, committed: true };
  }

  async function dismissBackfill(destinationRaw: string, rawBody: unknown, authorized: () => boolean): Promise<TelemetryParityReply> {
    if (!authorized()) return revoked();
    const destination = decodeDestinationKind(destinationRaw);
    if (!destination) return refuse(400, 'invalid_id');
    if (!isEmptyBody(rawBody)) return refuse(400, 'invalid_body');
    if (!authorized()) return revoked();
    deps.dismissBackfill(destination);
    if (!authorized()) return committedAfterRevoke();
    return { status: 200, body: { ok: true }, committed: true };
  }

  return {
    readStatus,
    readPreview,
    setFilter,
    setAdvanced,
    sendTest,
    resetInstallId,
    clearOfflineQueue,
    deleteLocalData,
    resumeExport,
    readBackfillOffer,
    readBackfillStatus,
    cancelBackfill,
    dismissBackfill,
  };
}

/** Builds the default host wired with lazy service wrappers (never eager references). */
export function createDefaultAnnexTelemetryParityHost(broadcastSnapshotRefresh: () => void) {
  return createAnnexTelemetryParityHost({
    getStatus: () => control.getStatus(),
    setFilter: (destinationId, level, preset, precondition) =>
      (precondition ? control.setFilter(destinationId, level, preset, precondition) : control.setFilter(destinationId, level, preset)),
    setAdvanced: (input, precondition) =>
      (precondition ? control.setAdvanced(input, precondition) : control.setAdvanced(input)),
    sendTest: (destinationId, precondition) =>
      (precondition ? control.sendTest(destinationId, precondition) : control.sendTest(destinationId)),
    getPreview: () => control.getPreview(),
    resetInstallId: (precondition) =>
      (precondition ? control.resetInstallId(precondition) : control.resetInstallId()),
    clearOfflineQueue: (precondition) =>
      (precondition ? control.clearOfflineQueue(precondition) : control.clearOfflineQueue()),
    deleteLocalData: (precondition) =>
      (precondition ? control.deleteLocalData(precondition) : control.deleteLocalData()),
    resumeExport: (preconditions) =>
      (preconditions ? control.resumeExport(preconditions) : control.resumeExport()),
    getBackfillOffer: (destinationId) => backfill.getBackfillOffer(destinationId),
    getBackfillStatus: (destinationId) => backfill.getBackfillStatus(destinationId),
    cancelBackfill: (destinationId) => backfill.cancelBackfill(destinationId),
    dismissBackfill: (destinationId) => backfill.dismissBackfill(destinationId),
    broadcastSnapshotRefresh,
  });
}
