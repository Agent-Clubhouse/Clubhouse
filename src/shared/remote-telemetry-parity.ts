/**
 * Shared route paths, validators, and redacted wire types for remote telemetry
 * settings parity (#4665).
 *
 * Security invariants:
 * - Endpoints, headers, credentials, key fragments, hash salts, and host
 *   filesystem paths (such as `pausedFileCopy`) never cross Annex.
 * - Configuration state is projected as configured/not-configured booleans only.
 */
import {
  TELEMETRY_DESTINATION_KINDS,
  type BackfillOffer,
  type BackfillStatus,
  type OtlpTemporality,
  type SecureStorageState,
  type TelemetryDestinationHealth,
  type TelemetryDestinationKind,
  type TelemetryFilterPreset,
  type TelemetryPreviewItem,
  type TelemetryTestReport,
} from './telemetry/settings-types';
import type { TelemetryLevel } from './telemetry/attributes';

export const TELEMETRY_STATUS_PATH = '/api/v1/app/telemetry/status';
export const TELEMETRY_PREVIEW_PATH = '/api/v1/app/telemetry/preview';
export const TELEMETRY_FILTER_PATH = '/api/v1/app/telemetry/filter';
export const TELEMETRY_ADVANCED_PATH = '/api/v1/app/telemetry/advanced';
export const TELEMETRY_TEST_PATH = '/api/v1/app/telemetry/test';
export const TELEMETRY_RESET_ID_PATH = '/api/v1/app/telemetry/reset-id';
export const TELEMETRY_CLEAR_OFFLINE_PATH = '/api/v1/app/telemetry/clear-offline';
export const TELEMETRY_DELETE_LOCAL_DATA_PATH = '/api/v1/app/telemetry/delete-local-data';
export const TELEMETRY_RESUME_PATH = '/api/v1/app/telemetry/resume';

export function telemetryBackfillOfferPath(destination: TelemetryDestinationKind): string {
  return `/api/v1/app/telemetry/destinations/${encodeURIComponent(destination)}/backfill/offer`;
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
