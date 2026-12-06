/**
 * Shared route paths, validators, and redacted wire types for remote telemetry
 * settings parity (#4665).
 *
 * Security invariants:
 * - Remote controllers may submit credentials (Azure connection string, OTLP
 *   endpoint and headers) to store on the host, or revoke/clear them.
 * - Replies never return or echo any secret, endpoint, host, header name/value,
 *   key fragment, hash salt, or host filesystem path (`pausedFileCopy`).
 * - Configuration state is projected as configured/not-configured booleans only.
 */
import {
  BACKFILL_DAY_CHOICES,
  TELEMETRY_DESTINATION_KINDS,
  type BackfillOffer,
  type BackfillRange,
  type BackfillStatus,
  type OtlpTemporality,
  type SecureStorageState,
  type TelemetryConfirmation,
  type TelemetryDestinationHealth,
  type TelemetryDestinationKind,
  type TelemetryFilterPreset,
  type TelemetryPreviewItem,
  type TelemetryTestReport,
} from './telemetry/settings-types';
import type { TelemetryLevel } from './telemetry/attributes';

export const TELEMETRY_STATUS_PATH = '/api/v1/app/telemetry/status';
export const TELEMETRY_PREVIEW_PATH = '/api/v1/app/telemetry/preview';
export const TELEMETRY_SAVE_AZURE_PATH = '/api/v1/app/telemetry/azure';
export const TELEMETRY_CLEAR_AZURE_PATH = '/api/v1/app/telemetry/azure/clear';
export const TELEMETRY_SAVE_OTLP_PATH = '/api/v1/app/telemetry/otlp';
export const TELEMETRY_CLEAR_OTLP_PATH = '/api/v1/app/telemetry/otlp/clear';
export const TELEMETRY_FILTER_PATH = '/api/v1/app/telemetry/filter';
export const TELEMETRY_ADVANCED_PATH = '/api/v1/app/telemetry/advanced';
export const TELEMETRY_TEST_PATH = '/api/v1/app/telemetry/test';
export const TELEMETRY_RESET_ID_PATH = '/api/v1/app/telemetry/reset-id';
export const TELEMETRY_CLEAR_OFFLINE_PATH = '/api/v1/app/telemetry/clear-offline';
export const TELEMETRY_DELETE_LOCAL_DATA_PATH = '/api/v1/app/telemetry/delete-local-data';
export const TELEMETRY_RESUME_PATH = '/api/v1/app/telemetry/resume';

/** UTF-8 byte caps matching local IPC limits; HTTP body caps cover 6x JSON escaping. */
export const MAX_AZURE_CONNECTION_STRING_BYTES = 4096;
export const MAX_OTLP_ENDPOINT_BYTES = 2048;
export const MAX_OTLP_HEADERS = 20;
export const MAX_OTLP_HEADER_NAME_BYTES = 128;
export const MAX_OTLP_HEADER_VALUE_BYTES = 8192;
export const MAX_TELEMETRY_ACK_HOST_BYTES = 300;
/** Covers MAX_AZURE_CONNECTION_STRING_BYTES + MAX_TELEMETRY_ACK_HOST_BYTES at 6x JSON escaping + framing. */
export const TELEMETRY_PARITY_SAVE_AZURE_MAX_BYTES = 32 * 1024;
/** Covers MAX_OTLP_ENDPOINT_BYTES + MAX_OTLP_HEADERS * (name + value) + ack.host at 6x JSON escaping + framing. */
export const TELEMETRY_PARITY_SAVE_OTLP_MAX_BYTES = 1024 * 1024;

export function telemetryBackfillOfferPath(destination: TelemetryDestinationKind): string {
  return `/api/v1/app/telemetry/destinations/${encodeURIComponent(destination)}/backfill/offer`;
}

export function telemetryBackfillStartPath(destination: TelemetryDestinationKind): string {
  return `/api/v1/app/telemetry/destinations/${encodeURIComponent(destination)}/backfill/start`;
}

export function telemetryBackfillStatusPath(destination: TelemetryDestinationKind): string {
  return `/api/v1/app/telemetry/destinations/${encodeURIComponent(destination)}/backfill/status`;
}

export function telemetryBackfillCancelPath(destination: TelemetryDestinationKind): string {
  return `/api/v1/app/telemetry/destinations/${encodeURIComponent(destination)}/backfill/cancel`;
}

export function telemetryBackfillDismissPath(destination: TelemetryDestinationKind): string {
  return `/api/v1/app/telemetry/destinations/${encodeURIComponent(destination)}/backfill/dismiss`;
}

export function isValidTelemetryDestinationKind(value: unknown): value is TelemetryDestinationKind {
  return typeof value === 'string' && (TELEMETRY_DESTINATION_KINDS as readonly string[]).includes(value);
}

export function isValidBackfillRange(value: unknown): value is BackfillRange {
  return value === 'all' || (typeof value === 'number' && (BACKFILL_DAY_CHOICES as readonly number[]).includes(value));
}

/** Extracts the ingestion host locally from a controller-entered Azure connection string (never from host replies). */
export function extractAzureConnectionStringHost(connectionString: string): string | undefined {
  let endpoint: string | undefined;
  for (const part of connectionString.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim().toLowerCase() === 'ingestionendpoint') {
      endpoint = part.slice(eq + 1).trim();
    }
  }
  if (!endpoint) return undefined;
  try {
    return new URL(endpoint).host || undefined;
  } catch {
    return undefined;
  }
}

/** Extracts the host locally from a controller-entered OTLP endpoint URL (never from host replies). */
export function extractOtlpEndpointHost(endpoint: string): string | undefined {
  try {
    return new URL(endpoint.trim()).host || undefined;
  } catch {
    return undefined;
  }
}

/** Redacted per-destination status: omits endpoint hostnames. */
export interface RemoteTelemetryDestinationStatus {
  id: string;
  kind: TelemetryDestinationKind;
  label: string;
  enabled: boolean;
  level: TelemetryLevel;
  preset: TelemetryFilterPreset;
  configured: boolean;
  active: boolean;
  health: TelemetryDestinationHealth;
  offlineQueue: boolean;
  userOff?: boolean;
}

/**
 * Redacted telemetry status safe to send over Annex: omits endpoints, headers,
 * instrumentation key fragments, confirmed hosts, hash salt, and host file paths.
 */
export interface RemoteTelemetryStatus {
  exportPaused: boolean;
  enabled: boolean;
  running: boolean;
  destinations: RemoteTelemetryDestinationStatus[];
  sampleRate: number;
  azure: { configured: boolean };
  otlp: { configured: boolean; temporality: OtlpTemporality };
  installId?: string;
  consentAccepted: boolean;
  secureStorage: SecureStorageState;
  weakStorageAccepted: boolean;
  offlineItems: number;
  lastError?: string;
}

export type RemoteTelemetryActionResult =
  | { ok: true; status: RemoteTelemetryStatus }
  | { ok: false; reason: string; message: string; status: RemoteTelemetryStatus };

/** Save replies never echo submitted endpoints, hosts, connection strings, or headers. */
export type RemoteTelemetryEnableResult =
  | RemoteTelemetryActionResult
  | {
      ok: false;
      reason: 'needs_confirmation';
      needs: TelemetryConfirmation[];
      status: RemoteTelemetryStatus;
    };

export interface RemoteTelemetrySaveAcknowledgements {
  host?: string;
  weakStorage?: boolean;
}

export interface RemoteTelemetryOtlpHeaderInput {
  name: string;
  value: string;
}

export interface RemoteTelemetryOtlpConfigInput {
  endpoint: string;
  headers: RemoteTelemetryOtlpHeaderInput[];
}

export interface RemoteTelemetryStatusResponse {
  status: RemoteTelemetryStatus;
}

export interface RemoteTelemetryPreviewResponse {
  items: TelemetryPreviewItem[];
  truncated?: boolean;
}

export type RemoteTelemetryTestResponse = TelemetryTestReport;

export interface RemoteBackfillOfferResponse {
  offer: BackfillOffer | null;
}

export interface RemoteBackfillStatusResponse {
  status: BackfillStatus | null;
}

export interface RemoteBackfillStartResponse {
  ok: boolean;
  reason?: string;
}

export interface RemoteBackfillActionResponse {
  ok: true;
}

export interface RemoteTelemetryFilterInput {
  destination: TelemetryDestinationKind;
  level: TelemetryLevel;
  preset: TelemetryFilterPreset;
}

export interface RemoteTelemetryAdvancedInput {
  sampleRate?: number;
  otlpTemporality?: OtlpTemporality;
}
