/**
 * Host read/write handlers for remote telemetry settings parity (#4665):
 * - GET  /api/v1/app/telemetry/status
 * - GET  /api/v1/app/telemetry/preview
 * - POST /api/v1/app/telemetry/azure
 * - POST /api/v1/app/telemetry/azure/clear
 * - POST /api/v1/app/telemetry/otlp
 * - POST /api/v1/app/telemetry/otlp/clear
 * - POST /api/v1/app/telemetry/filter
 * - POST /api/v1/app/telemetry/advanced
 * - POST /api/v1/app/telemetry/test
 * - POST /api/v1/app/telemetry/reset-id
 * - POST /api/v1/app/telemetry/clear-offline
 * - POST /api/v1/app/telemetry/delete-local-data
 * - POST /api/v1/app/telemetry/resume
 * - GET  /api/v1/app/telemetry/destinations/:id/backfill/offer
 * - POST /api/v1/app/telemetry/destinations/:id/backfill/start
 * - GET  /api/v1/app/telemetry/destinations/:id/backfill/status
 * - POST /api/v1/app/telemetry/destinations/:id/backfill/cancel
 * - POST /api/v1/app/telemetry/destinations/:id/backfill/dismiss
 *
 * Security invariants:
 * - Remote controllers may submit Azure connection strings and OTLP endpoints/headers
 *   to store on the host via host safeStorage, or clear/revoke them.
 * - Replies never return or echo any secret, endpoint, host, header name/value,
 *   key fragment, hash salt, or host filesystem path; configuration state is
 *   projected as configured/not-configured booleans only.
 * - No free-text exporter/runtime errors cross Annex: health, lastError,
 *   test, and action failure messages are mapped to a closed set of safe
 *   plain-words strings.
 * - Local JSONL diagnostics are never exported or read here; preview returns
 *   only the post-redaction ring buffer of already-exported items, and backfill
 *   start enforces the exact local consent/active/offer preconditions.
 */
import { TELEMETRY_LEVELS, type TelemetryLevel } from '../../shared/telemetry/attributes';
import {
  TELEMETRY_FILTER_PRESETS,
  type BackfillOffer,
  type BackfillRange,
  type BackfillStatus,
  type OtlpTemporality,
  type TelemetryAcknowledgements,
  type TelemetryActionResult,
  type TelemetryConfirmation,
  type TelemetryDestinationKind,
  type TelemetryEnableResult,
  type TelemetryFilterPreset,
  type TelemetryPreviewItem,
  type TelemetryStatus,
  type TelemetryTestReport,
} from '../../shared/telemetry/settings-types';
import {
  isValidBackfillRange,
  isValidTelemetryDestinationKind,
  MAX_AZURE_CONNECTION_STRING_BYTES,
  MAX_OTLP_ENDPOINT_BYTES,
  MAX_OTLP_HEADER_NAME_BYTES,
  MAX_OTLP_HEADER_VALUE_BYTES,
  MAX_OTLP_HEADERS,
  MAX_TELEMETRY_ACK_HOST_BYTES,
  TELEMETRY_PARITY_SAVE_AZURE_MAX_BYTES,
  TELEMETRY_PARITY_SAVE_OTLP_MAX_BYTES,
  type RemoteTelemetryActionResult,
  type RemoteTelemetryDestinationStatus,
  type RemoteTelemetryEnableResult,
  type RemoteTelemetryOtlpConfigInput,
  type RemoteTelemetryStatus,
} from '../../shared/remote-telemetry-parity';
import type { BackfillStartPrecondition } from '../telemetry/backfill';
import type {
  AdvancedInput,
  OtlpConfigInput,
  TelemetryResumePreconditions,
  TelemetrySecretAndSettingsPreconditions,
} from '../telemetry/control';
import { redactSecretValues } from '../telemetry/diag-redaction';
import type { SettingsCommitPrecondition } from './settings-store';
import { isRouteAnswer, saving, whileAuthorized, type ParityAccess, type Saving } from './annex-parity-access';
import { bodyFields, emptyBody, idFrom, invalidBody, isSafeName, okUnlessCut, roomIn } from './annex-parity-input';
import type { ParityReply } from './annex-parity-routes';

export { TELEMETRY_PARITY_SAVE_AZURE_MAX_BYTES, TELEMETRY_PARITY_SAVE_OTLP_MAX_BYTES };

export type TelemetryParityReply = ParityReply;

export const TELEMETRY_PARITY_WRITE_MAX_BYTES = 16 * 1024;
/** Mirrors PREVIEW_CAPACITY in telemetry/preview-tee.ts without statically importing telemetry runtime modules. */
export const MAX_TELEMETRY_PREVIEW_ITEMS = 200;
export const MAX_TELEMETRY_PREVIEW_BYTES = 256 * 1024;
const MAX_MESSAGE_CHARS = 240;

const SAFE_REASON_CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CONNECTION_STRING_FIELD_RE = /(?:InstrumentationKey|IngestionEndpoint|LiveEndpoint|ApplicationId)=[^;\s,)'"]+/gi;
const URL_RE = /https?:\/\/[^\s,);'"]+/gi;
const HOST_PATH_RE = /(?:[A-Za-z]:\\|\/(?:Users|home|var|tmp|private|etc|opt|Library|mnt|Volumes|root|srv|usr|proc|sys)\/)[^\s,);'"]+/gi;

/** Closed allowlist of static plain-words export/test messages from telemetry/control.ts and destinations/registry.ts. */
const SAFE_EXPORT_MESSAGES = new Set<string>([
  'Accepted',
  'Unknown destination.',
  'Turn this destination on to send a test event.',
  'No response from the destination within 10 seconds.',
  'Rejected (HTTP 400). Check the instrumentation key in the connection string.',
  'Rejected (HTTP 401). Local authentication is probably disabled on this resource; Entra ID sign-in is not supported yet.',
  'Rejected (HTTP 403). Local authentication is probably disabled on this resource; Entra ID sign-in is not supported yet.',
  'Rejected (HTTP 401). Reconnect Feedback in Settings, Feedback.',
  'Rejected (HTTP 403). The developer hasn\'t enabled telemetry for Clubhouse yet.',
  'Not sent: Feedback isn\'t connected right now. It resumes when Feedback reconnects.',
  'Rejected (HTTP 401). Check the headers.',
  'Rejected (HTTP 403). Check the headers.',
  'Not found (HTTP 404). Check the base path: Clubhouse appends /v1/traces, /v1/metrics and /v1/logs.',
  'Rejected (HTTP 415). This backend does not accept OTLP over HTTP/JSON.',
  'Could not resolve the host. Check the address and any proxy settings.',
  'Connection refused. Is the collector running?',
  'The TLS connection failed. Check the endpoint certificate.',
  'Export failed.',
]);
const SAFE_HTTP_REJECTED_RE = /^Rejected \(HTTP [1-5][0-9]{2}\)\.$/;

const SAFE_ACTION_MESSAGES = new Set<string>([
  'Unknown telemetry level.',
  'Unknown filter preset.',
  'Unknown destination.',
  'The sample rate must be greater than 0 and at most 1.',
  'Unknown metric temporality.',
  'Couldn\'t save this choice, so telemetry stays paused. Try again.',
  'Paste the full connection string. Ingestion with only an instrumentation key was retired in 2025.',
  'Secure storage is not available on this system, so secrets cannot be saved.',
  'Each header name can be used only once.',
  'A header name is not a valid HTTP token.',
  'A header name is reserved.',
  'Enter a value for every header.',
  'No destination is configured.',
  'No connection string is saved.',
  'The connection string has no valid InstrumentationKey.',
  'The connection string has no IngestionEndpoint.',
  'The ingestion endpoint is not an Application Insights host.',
  'The ingestion endpoint is not an Application Insights host. Use Other destinations (OTLP) for any other backend.',
  'The endpoint must use HTTPS (plain HTTP is allowed only for localhost).',
  'The endpoint is not a valid URL.',
  'The endpoint must not contain a username or password.',
  'The destination is not valid.',
  'Telemetry action failed.',
]);

/** Fixed plain-words replacements for local errors that otherwise interpolate user-entered header names. */
const SAFE_REASON_MESSAGES: Readonly<Record<string, string>> = {
  invalid_header_name: 'A header name is not a valid HTTP token.',
  reserved_header_name: 'A header name is reserved.',
  missing_header_value: 'Enter a value for every header.',
};

const VALID_CONFIRMATIONS = new Set<TelemetryConfirmation>(['consent', 'destination', 'weak_storage']);
const SAFE_BACKFILL_START_REASONS = new Set<string>(['no_offer', 'already_running', 'not_reachable']);

export interface AnnexTelemetryParityDeps {
  getStatus: () => Promise<TelemetryStatus>;
  saveAzure: (
    connectionString: string,
    ack?: TelemetryAcknowledgements,
    preconditions?: TelemetrySecretAndSettingsPreconditions,
  ) => Promise<TelemetryEnableResult>;
  clearAzure: (preconditions?: TelemetrySecretAndSettingsPreconditions) => Promise<TelemetryActionResult>;
  saveOtlp: (
    input: OtlpConfigInput,
    ack?: TelemetryAcknowledgements,
    preconditions?: TelemetrySecretAndSettingsPreconditions,
  ) => Promise<TelemetryEnableResult>;
  clearOtlp: (preconditions?: TelemetrySecretAndSettingsPreconditions) => Promise<TelemetryActionResult>;
  setFilter: (
    destinationId: string,
    level: TelemetryLevel,
    preset: TelemetryFilterPreset,
    precondition?: SettingsCommitPrecondition,
  ) => Promise<TelemetryActionResult>;
  setAdvanced: (
    input: AdvancedInput,
    precondition?: SettingsCommitPrecondition,
  ) => Promise<TelemetryActionResult>;
  sendTest: (destinationId: string, precondition?: () => void) => Promise<TelemetryTestReport>;
  getPreview: () => TelemetryPreviewItem[] | Promise<TelemetryPreviewItem[]>;
  resetInstallId: (precondition?: SettingsCommitPrecondition) => Promise<TelemetryActionResult>;
  clearOfflineQueue: (precondition?: () => void) => Promise<TelemetryActionResult>;
  deleteLocalData: (precondition?: SettingsCommitPrecondition) => Promise<TelemetryActionResult>;
  resumeExport: (preconditions?: TelemetryResumePreconditions) => Promise<TelemetryActionResult>;
  getBackfillOffer: (destinationId: string) => Promise<BackfillOffer | null>;
  startBackfill: (
    destinationId: string,
    range: BackfillRange,
    precondition?: BackfillStartPrecondition,
  ) => Promise<{ ok: boolean; reason?: string }>;
  getBackfillStatus: (destinationId: string) => BackfillStatus | null | Promise<BackfillStatus | null>;
  cancelBackfill: (destinationId: string, precondition?: () => void) => void | Promise<void>;
  dismissBackfill: (destinationId: string, precondition?: () => void) => void | Promise<void>;
  broadcastSnapshotRefresh: () => void;
}

const ok = (body: unknown): ParityReply => ({ status: 200, body });

const destinationFrom = (raw: string): TelemetryDestinationKind => idFrom(raw, isValidTelemetryDestinationKind) as TelemetryDestinationKind;

/** One of these, or `invalid_body`. */
const oneOf = <T>(all: readonly T[], value: unknown): T => (all.includes(value as T) ? value as T : invalidBody());

const textWithin = (value: unknown, maxBytes: number): string => (
  typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= maxBytes ? value : invalidBody()
);
const filledText = (value: unknown, maxBytes: number): string => (textWithin(value, maxBytes).trim() ? value as string : invalidBody());

/**
 * Maps any export/health/test message to a closed allowlist of safe static
 * plain-words strings; unmapped free text (such as raw Node errno messages
 * carrying IP:port) always collapses to "Export failed.".
 */
export function safeRemoteExportMessage(raw: string): string {
  if (SAFE_EXPORT_MESSAGES.has(raw) || SAFE_HTTP_REJECTED_RE.test(raw)) return raw;
  return 'Export failed.';
}

function safeRemoteActionMessage(raw: string, reason?: string): string {
  if (reason && Object.prototype.hasOwnProperty.call(SAFE_REASON_MESSAGES, reason)) {
    return SAFE_REASON_MESSAGES[reason];
  }
  return SAFE_ACTION_MESSAGES.has(raw) ? raw : 'Telemetry action failed.';
}

/** Defense-in-depth redaction for post-redaction preview text attributes. */
export function redactTelemetryText(raw: string): string {
  const redacted = redactSecretValues(raw)
    .replace(CONNECTION_STRING_FIELD_RE, '[redacted]')
    .replace(URL_RE, '[redacted-url]')
    .replace(HOST_PATH_RE, '[redacted-path]');
  return redacted.length > MAX_MESSAGE_CHARS ? `${redacted.slice(0, MAX_MESSAGE_CHARS - 1)}…` : redacted;
}

/** Projects TelemetryStatus to a redacted remote view without endpoints, headers, key fragments, host paths, or raw error text. */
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
          ? { message: safeRemoteExportMessage(d.health.message) }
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
    ...(typeof raw.lastError === 'string' && raw.lastError.length > 0
      ? { lastError: safeRemoteExportMessage(raw.lastError) }
      : {}),
  };
}

function projectActionResult(raw: TelemetryActionResult): RemoteTelemetryActionResult {
  const status = projectTelemetryStatus(raw.status);
  if (raw.ok === true) return { ok: true, status };
  const reason = typeof raw.reason === 'string' && SAFE_REASON_CODE_RE.test(raw.reason) ? raw.reason : 'action_failed';
  return {
    ok: false,
    reason,
    message: safeRemoteActionMessage(typeof raw.message === 'string' ? raw.message : '', reason),
    status,
  };
}

/** Projects a save/enable result without echoing submitted hosts, endpoints, headers, or connection strings. */
function projectEnableResult(raw: TelemetryEnableResult): RemoteTelemetryEnableResult {
  if (raw.ok === false && 'needs' in raw) {
    const needs = Array.isArray(raw.needs)
      ? raw.needs.filter((n): n is TelemetryConfirmation => typeof n === 'string' && VALID_CONFIRMATIONS.has(n as TelemetryConfirmation))
      : [];
    return {
      ok: false,
      reason: 'needs_confirmation',
      needs,
      status: projectTelemetryStatus(raw.status),
    };
  }
  return projectActionResult(raw);
}

function acknowledgementsFrom(raw: unknown): TelemetryAcknowledgements | undefined {
  if (raw === undefined) return undefined;
  const { host, weakStorage } = bodyFields(raw, ['host', 'weakStorage']);
  return {
    ...(host !== undefined && { host: textWithin(host, MAX_TELEMETRY_ACK_HOST_BYTES) || invalidBody() }),
    ...(weakStorage !== undefined && { weakStorage: typeof weakStorage === 'boolean' ? weakStorage : invalidBody() }),
  };
}

function azureFrom(body: unknown): { connectionString: string; ack: TelemetryAcknowledgements | undefined } {
  const { connectionString, ack } = bodyFields(body, ['connectionString', 'ack']);
  return { connectionString: filledText(connectionString, MAX_AZURE_CONNECTION_STRING_BYTES), ack: acknowledgementsFrom(ack) };
}

function otlpFrom(body: unknown): { input: RemoteTelemetryOtlpConfigInput; ack: TelemetryAcknowledgements | undefined } {
  const { endpoint, headers, ack } = bodyFields(body, ['endpoint', 'headers', 'ack']);
  if (!Array.isArray(headers) || headers.length > MAX_OTLP_HEADERS) return invalidBody();
  return {
    input: {
      endpoint: filledText(endpoint, MAX_OTLP_ENDPOINT_BYTES),
      headers: headers.map((header) => {
        const { name, value } = bodyFields(header, ['name', 'value']);
        return { name: textWithin(name, MAX_OTLP_HEADER_NAME_BYTES), value: textWithin(value, MAX_OTLP_HEADER_VALUE_BYTES) };
      }),
    },
    ack: acknowledgementsFrom(ack),
  };
}

function filterFrom(body: unknown): { destination: TelemetryDestinationKind; level: TelemetryLevel; preset: TelemetryFilterPreset } {
  const { destination, level, preset } = bodyFields(body, ['destination', 'level', 'preset']);
  if (!isValidTelemetryDestinationKind(destination)) return invalidBody();
  return { destination, level: oneOf(TELEMETRY_LEVELS, level), preset: oneOf(TELEMETRY_FILTER_PRESETS, preset) };
}

function advancedFrom(body: unknown): AdvancedInput {
  const { sampleRate, otlpTemporality } = bodyFields(body, ['sampleRate', 'otlpTemporality']);
  if (sampleRate === undefined && otlpTemporality === undefined) return invalidBody();
  return {
    ...(sampleRate !== undefined && { sampleRate: typeof sampleRate === 'number' && sampleRate > 0 && sampleRate <= 1 ? sampleRate : invalidBody() }),
    ...(otlpTemporality !== undefined && { otlpTemporality: oneOf<OtlpTemporality>(['cumulative', 'delta'], otlpTemporality) }),
  };
}

function testFrom(body: unknown): TelemetryDestinationKind {
  const { destination } = bodyFields(body, ['destination']);
  return isValidTelemetryDestinationKind(destination) ? destination : invalidBody();
}

function rangeFrom(body: unknown): BackfillRange {
  const { range } = bodyFields(body, ['range']);
  return isValidBackfillRange(range) ? range : invalidBody();
}

function projectPreviewItem(raw: TelemetryPreviewItem): TelemetryPreviewItem | null {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.signal !== 'traces' && raw.signal !== 'metrics' && raw.signal !== 'logs') return null;
  if (typeof raw.name !== 'string' || typeof raw.time !== 'number' || !Number.isFinite(raw.time)) return null;
  const attributes: Record<string, string | number | boolean> = {};
  if (raw.attributes && typeof raw.attributes === 'object' && !Array.isArray(raw.attributes)) {
    for (const [key, val] of Object.entries(raw.attributes)) {
      if (!isSafeName(key) || key.length > 128) continue;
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

function previewReply(raw: TelemetryPreviewItem[]): ParityReply {
  const { take, wasCut } = roomIn([], MAX_TELEMETRY_PREVIEW_BYTES);
  const items = (Array.isArray(raw) ? raw : []).map(projectPreviewItem).filter((item) => item !== null);
  return okUnlessCut({ items: take(items, MAX_TELEMETRY_PREVIEW_ITEMS) }, wasCut());
}

function projectTestReport(raw: TelemetryTestReport): TelemetryTestReport {
  return {
    ok: raw.ok === true,
    ...(typeof raw.latencyMs === 'number' && Number.isFinite(raw.latencyMs) ? { latencyMs: raw.latencyMs } : {}),
    ...(typeof raw.httpStatus === 'number' && Number.isSafeInteger(raw.httpStatus) ? { httpStatus: raw.httpStatus } : {}),
    message: safeRemoteExportMessage(typeof raw.message === 'string' ? raw.message : (raw.ok ? 'Accepted' : 'Export failed.')),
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

/** Checks access right before the settings are saved. */
const settingsGuard = ({ check, made }: Saving): SettingsCommitPrecondition => ({ prepare: async () => check(), check, atomicCommitted: made });

/** The same for a secret and the settings that go with it: once one is saved, the other always follows. */
function secretAndSettingsGuards({ check, made }: Saving): TelemetrySecretAndSettingsPreconditions {
  let begun = false;
  const at: Saving = { check: () => { if (!begun) check(); }, made: () => { begun = true; made(); } };
  return { secret: { check: at.check, committed: at.made }, settings: settingsGuard(at) };
}

export function createAnnexTelemetryParityHost(deps: AnnexTelemetryParityDeps) {
  const read = (run: (step: ParityAccess['step']) => Promise<ParityReply>) => (authorized: () => boolean): Promise<ParityReply> =>
    whileAuthorized(authorized, ({ step }) => run(step));

  /** A route that changes something. `parse` reads the body before anything is asked. */
  const change = <Input>(parse: (body: unknown) => Input, run: (access: ParityAccess, input: Input) => Promise<ParityReply>) =>
    (body: unknown, authorized: () => boolean): Promise<ParityReply> => whileAuthorized(authorized, async (access) => run(access, parse(body)));

  /** A change to the telemetry settings, which is saved when the service says so or that it succeeded. */
  const changeSettings = <Input, Result extends TelemetryEnableResult = TelemetryActionResult>(
    parse: (body: unknown) => Input, run: (input: Input, at: Saving) => Promise<Result>, answer: (result: Result) => unknown = projectActionResult as (result: Result) => unknown,
  ) => change(parse, (access, input) => saving(access, async (at) => {
    const result = await run(input, at);
    if (result.ok) at.made();
    return ok(answer(result));
  }, { shown: deps.broadcastSnapshotRefresh }));

  const readStatus = read(async (step) => ok({ status: projectTelemetryStatus(await step(() => deps.getStatus())) }));

  const readPreview = read(async (step) => previewReply(await step(() => deps.getPreview())));

  const saveAzure = changeSettings(azureFrom, ({ connectionString, ack }, at) => deps.saveAzure(connectionString, ack, secretAndSettingsGuards(at)), projectEnableResult);
  const clearAzure = changeSettings(emptyBody, (_input, at) => deps.clearAzure(secretAndSettingsGuards(at)));
  const saveOtlp = changeSettings(otlpFrom, ({ input, ack }, at) => deps.saveOtlp(input, ack, secretAndSettingsGuards(at)), projectEnableResult);
  const clearOtlp = changeSettings(emptyBody, (_input, at) => deps.clearOtlp(secretAndSettingsGuards(at)));
  const setFilter = changeSettings(filterFrom, ({ destination, level, preset }, at) => deps.setFilter(destination, level, preset, settingsGuard(at)));
  const setAdvanced = changeSettings(advancedFrom, (input, at) => deps.setAdvanced(input, settingsGuard(at)));
  const resetInstallId = changeSettings(emptyBody, (_input, at) => deps.resetInstallId(settingsGuard(at)));
  const clearOfflineQueue = changeSettings(emptyBody, (_input, { check }) => deps.clearOfflineQueue(check));
  const deleteLocalData = changeSettings(emptyBody, (_input, at) => deps.deleteLocalData(settingsGuard(at)));

  // From when the check right before sending passes, data may have left the machine, whatever the report says.
  const sendTest = change(testFrom, (access, destination) => saving(access, async ({ check, made }) => {
    const report = await deps.sendTest(destination, () => { check(); made(); });
    if (report.ok) made();
    return ok(projectTestReport(report));
  }));

  // Export that wasn't paused resumes successfully without saving anything.
  const resumeExport = change(emptyBody, (access) => saving(access, async (at) => ok(projectActionResult(await deps.resumeExport({
    optIn: settingsGuard(at),
    isPreconditionError: isRouteAnswer,
    onCommitted: at.made,
  }))), { shown: deps.broadcastSnapshotRefresh }));

  /** A route about the history a destination can be sent. */
  const aboutBackfill = <Input>(parse: (body: unknown) => Input, run: (access: ParityAccess, destination: TelemetryDestinationKind, input: Input) => Promise<ParityReply>) =>
    (destinationRaw: string, body: unknown, authorized: () => boolean): Promise<ParityReply> => whileAuthorized(authorized, async (access) => {
      const destination = destinationFrom(destinationRaw);
      return run(access, destination, parse(body));
    });

  const readBackfill = (run: (destination: TelemetryDestinationKind) => Promise<unknown>) => (destinationRaw: string, authorized: () => boolean) =>
    aboutBackfill(emptyBody, async ({ step }, destination) => ok(await step(() => run(destination))))(destinationRaw, undefined, authorized);

  const readBackfillOffer = readBackfill(async (destination) => ({ offer: projectBackfillOffer(await deps.getBackfillOffer(destination)) }));
  const readBackfillStatus = readBackfill(async (destination) => ({ status: projectBackfillStatus(await deps.getBackfillStatus(destination)) }));

  const startBackfill = aboutBackfill(rangeFrom, async (access, destination, range) => {
    const noOffer = ok({ ok: false, reason: 'no_offer' });
    if (destination === 'framebriar') return noOffer;
    const status = await access.step(() => deps.getStatus());
    const entry = status.destinations.find((d) => d.id === destination);
    if (!status.consentAccepted || status.exportPaused || !entry?.enabled || !entry.active) return noOffer;
    return saving(access, async ({ check, made }) => {
      const result = await deps.startBackfill(destination, range, { check, committed: made });
      if (result.ok) made();
      const reason = result.reason !== undefined && SAFE_BACKFILL_START_REASONS.has(result.reason) ? result.reason : 'unknown';
      return ok(result.ok ? { ok: true } : { ok: false, reason });
    });
  });

  const endBackfill = (run: (destination: TelemetryDestinationKind, check: () => void) => void | Promise<void>) =>
    aboutBackfill(emptyBody, (access, destination) => saving(access, async ({ check, made }) => {
      await run(destination, check);
      made();
      return ok({ ok: true });
    }));
  const cancelBackfill = endBackfill((destination, check) => deps.cancelBackfill(destination, check));
  const dismissBackfill = endBackfill((destination, check) => deps.dismissBackfill(destination, check));

  return {
    readStatus,
    readPreview,
    saveAzure,
    clearAzure,
    saveOtlp,
    clearOtlp,
    setFilter,
    setAdvanced,
    sendTest,
    resetInstallId,
    clearOfflineQueue,
    deleteLocalData,
    resumeExport,
    readBackfillOffer,
    startBackfill,
    readBackfillStatus,
    cancelBackfill,
    dismissBackfill,
  };
}

/** Builds the default host wired with lazy dynamic imports (never eager telemetry service loads). */
export function createDefaultAnnexTelemetryParityHost(broadcastSnapshotRefresh: () => void) {
  return createAnnexTelemetryParityHost({
    getStatus: async () => (await import('../telemetry/control')).getStatus(),
    saveAzure: async (connectionString, ack, preconditions) => {
      const control = await import('../telemetry/control');
      if (preconditions) return control.saveAzureConnectionString(connectionString, ack, preconditions);
      return ack !== undefined
        ? control.saveAzureConnectionString(connectionString, ack)
        : control.saveAzureConnectionString(connectionString);
    },
    clearAzure: async (preconditions) => {
      const control = await import('../telemetry/control');
      return preconditions ? control.clearAzureConnectionString(preconditions) : control.clearAzureConnectionString();
    },
    saveOtlp: async (input, ack, preconditions) => {
      const control = await import('../telemetry/control');
      if (preconditions) return control.saveOtlpConfig(input, ack, preconditions);
      return ack !== undefined
        ? control.saveOtlpConfig(input, ack)
        : control.saveOtlpConfig(input);
    },
    clearOtlp: async (preconditions) => {
      const control = await import('../telemetry/control');
      return preconditions ? control.clearOtlpConfig(preconditions) : control.clearOtlpConfig();
    },
    setFilter: async (destinationId, level, preset, precondition) => {
      const control = await import('../telemetry/control');
      return precondition ? control.setFilter(destinationId, level, preset, precondition) : control.setFilter(destinationId, level, preset);
    },
    setAdvanced: async (input, precondition) => {
      const control = await import('../telemetry/control');
      return precondition ? control.setAdvanced(input, precondition) : control.setAdvanced(input);
    },
    sendTest: async (destinationId, precondition) => {
      const control = await import('../telemetry/control');
      return precondition ? control.sendTest(destinationId, precondition) : control.sendTest(destinationId);
    },
    getPreview: async () => (await import('../telemetry/control')).getPreview(),
    resetInstallId: async (precondition) => {
      const control = await import('../telemetry/control');
      return precondition ? control.resetInstallId(precondition) : control.resetInstallId();
    },
    clearOfflineQueue: async (precondition) => {
      const control = await import('../telemetry/control');
      return precondition ? control.clearOfflineQueue(precondition) : control.clearOfflineQueue();
    },
    deleteLocalData: async (precondition) => {
      const control = await import('../telemetry/control');
      return precondition ? control.deleteLocalData(precondition) : control.deleteLocalData();
    },
    resumeExport: async (preconditions) => {
      const control = await import('../telemetry/control');
      return preconditions ? control.resumeExport(preconditions) : control.resumeExport();
    },
    getBackfillOffer: async (destinationId) => (await import('../telemetry/backfill')).getBackfillOffer(destinationId),
    startBackfill: async (destinationId, range, precondition) => {
      const backfill = await import('../telemetry/backfill');
      return precondition
        ? backfill.startBackfill(destinationId, range, undefined, precondition)
        : backfill.startBackfill(destinationId, range);
    },
    getBackfillStatus: async (destinationId) => (await import('../telemetry/backfill')).getBackfillStatus(destinationId),
    cancelBackfill: async (destinationId, precondition) => {
      const backfill = await import('../telemetry/backfill');
      precondition?.();
      backfill.cancelBackfill(destinationId);
    },
    dismissBackfill: async (destinationId, precondition) => {
      const backfill = await import('../telemetry/backfill');
      precondition?.();
      backfill.dismissBackfill(destinationId);
    },
    broadcastSnapshotRefresh,
  });
}
