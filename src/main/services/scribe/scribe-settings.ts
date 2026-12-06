/**
 * User-configurable Scribe settings (#4754, #4755, #4756).
 *
 * Defaults:
 * - Enabled: absent means enabled; only an explicit `enabled: false` disables Scribe
 * - Raw events & snapshots: 50 MB total (user-configurable & expandable)
 * - Episodes: 20 MB total (user-configurable & expandable)
 * - Default inactivity alert: opt-in (30 min no_progress, notifyOnHostOffline: true)
 *
 * Sensible defaults apply only when a field is absent or invalid; saved user
 * values and any legacy/unknown keys (including invalid saved
 * `perScribeSoftRawBytes`) are preserved on disk and never deleted on save.
 */

import { createSettingsStore } from '../settings-store';
import {
  DEFAULT_SCRIBE_INACTIVITY_SETTINGS,
  type ScribeDefaultInactivitySettings,
  type ScribeInactivityAlertKind,
} from '../../../shared/scribe-ui';

export const DEFAULT_SCRIBE_RAW_MAX_BYTES = 50 * 1024 * 1024; // 50 MB
export const DEFAULT_SCRIBE_EPISODES_MAX_BYTES = 20 * 1024 * 1024; // 20 MB
export const MIN_SCRIBE_CAP_BYTES = 1 * 1024 * 1024; // 1 MB
export const MAX_SCRIBE_RAW_CAP_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB
export const MAX_SCRIBE_EPISODES_CAP_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB
const MIN_DEFAULT_INACTIVITY_MINUTES = 1;
const MAX_DEFAULT_INACTIVITY_MINUTES = 7 * 24 * 60;
const VALID_INACTIVITY_KINDS: ReadonlySet<string> = new Set(['no_progress', 'waiting_input', 'queue_unpicked']);

export interface ScribeSettings {
  /** Optional user on/off toggle for Scribe; absent means enabled (#4878). */
  enabled?: boolean;
  /** Opt-in user toggle for token-spending Scribe synthesis judge runs; OFF by default (#4758 PR B). */
  synthesisEnabled?: boolean;
  /** Opt-in user toggle for token-spending Scribe shadow comparison runs; OFF by default (#4758 PR B). */
  shadowRunsEnabled?: boolean;
  /** Total byte budget for `<baseDir>/scribe/raw/`. Default: 50 MB. */
  rawMaxBytes: number;
  /** Total byte budget for `<baseDir>/scribe/episodes/`. Default: 20 MB. */
  episodesMaxBytes: number;
  /** Optional explicit per-scribe soft unconsumed raw budget override in bytes. */
  perScribeSoftRawBytes?: number;
  /** Default inactivity alert configuration pre-filled for new scribes. */
  defaultInactivityAlert: ScribeDefaultInactivitySettings;
  /** Preserve any unrecognized/legacy keys rather than deleting saved user data. */
  [legacyKey: string]: unknown;
}

export const DEFAULT_SCRIBE_SETTINGS: ScribeSettings = {
  rawMaxBytes: DEFAULT_SCRIBE_RAW_MAX_BYTES,
  episodesMaxBytes: DEFAULT_SCRIBE_EPISODES_MAX_BYTES,
  defaultInactivityAlert: { ...DEFAULT_SCRIBE_INACTIVITY_SETTINGS },
};

function sanitizeCap(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const rounded = Math.floor(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

/**
 * Returns the effective `perScribeSoftRawBytes` for reads, ignoring invalid
 * saved values without deleting them from the persisted settings object.
 */
export function getEffectivePerScribeSoftRawBytes(
  settings: Pick<ScribeSettings, 'rawMaxBytes' | 'perScribeSoftRawBytes'>,
): number | undefined {
  const rawVal: unknown = settings.perScribeSoftRawBytes;
  if (typeof rawVal !== 'number' || !Number.isFinite(rawVal) || rawVal < MIN_SCRIBE_CAP_BYTES) {
    return undefined;
  }
  return Math.min(settings.rawMaxBytes, Math.floor(rawVal));
}

function normalizeDefaultInactivityAlert(raw: unknown): ScribeDefaultInactivitySettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_SCRIBE_INACTIVITY_SETTINGS };
  }
  const obj = raw as Record<string, unknown>;
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_SCRIBE_INACTIVITY_SETTINGS.enabled;
  const kind: ScribeInactivityAlertKind =
    typeof obj.kind === 'string' && VALID_INACTIVITY_KINDS.has(obj.kind)
      ? (obj.kind as ScribeInactivityAlertKind)
      : DEFAULT_SCRIBE_INACTIVITY_SETTINGS.kind;
  const thresholdMinutes = sanitizeCap(
    obj.thresholdMinutes,
    DEFAULT_SCRIBE_INACTIVITY_SETTINGS.thresholdMinutes,
    MIN_DEFAULT_INACTIVITY_MINUTES,
    MAX_DEFAULT_INACTIVITY_MINUTES,
  );
  const notifyOnHostOffline =
    typeof obj.notifyOnHostOffline === 'boolean'
      ? obj.notifyOnHostOffline
      : DEFAULT_SCRIBE_INACTIVITY_SETTINGS.notifyOnHostOffline;
  return { enabled, kind, thresholdMinutes, notifyOnHostOffline };
}

function normalizeScribeSettings(raw: Record<string, unknown>): ScribeSettings {
  const rawMaxBytes = sanitizeCap(
    raw.rawMaxBytes,
    DEFAULT_SCRIBE_RAW_MAX_BYTES,
    MIN_SCRIBE_CAP_BYTES,
    MAX_SCRIBE_RAW_CAP_BYTES,
  );
  const episodesMaxBytes = sanitizeCap(
    raw.episodesMaxBytes,
    DEFAULT_SCRIBE_EPISODES_MAX_BYTES,
    MIN_SCRIBE_CAP_BYTES,
    MAX_SCRIBE_EPISODES_CAP_BYTES,
  );
  const defaultInactivityAlert = normalizeDefaultInactivityAlert(raw.defaultInactivityAlert);

  // Preserve any unknown/legacy keys AND any saved invalid `perScribeSoftRawBytes`
  // untouched on disk; reads ignore invalid values via `getEffectivePerScribeSoftRawBytes`.
  const out: ScribeSettings = {
    ...raw,
    rawMaxBytes,
    episodesMaxBytes,
    defaultInactivityAlert,
  };
  if (typeof raw.enabled === 'boolean') {
    out.enabled = raw.enabled;
  }
  if (typeof raw.synthesisEnabled === 'boolean') {
    out.synthesisEnabled = raw.synthesisEnabled;
  }
  if (typeof raw.shadowRunsEnabled === 'boolean') {
    out.shadowRunsEnabled = raw.shadowRunsEnabled;
  }
  if (
    typeof raw.perScribeSoftRawBytes === 'number'
    && Number.isFinite(raw.perScribeSoftRawBytes)
    && raw.perScribeSoftRawBytes >= MIN_SCRIBE_CAP_BYTES
  ) {
    out.perScribeSoftRawBytes = Math.min(rawMaxBytes, Math.floor(raw.perScribeSoftRawBytes));
  }
  return out;
}

const store = createSettingsStore<ScribeSettings>(
  'scribe-settings.json',
  DEFAULT_SCRIBE_SETTINGS,
  normalizeScribeSettings,
  {
    audit: {
      key: 'scribe',
      keys: ['enabled', 'synthesisEnabled', 'shadowRunsEnabled', 'rawMaxBytes', 'episodesMaxBytes', 'perScribeSoftRawBytes', 'defaultInactivityAlert'],
    },
  },
);

export const getScribeSettings = store.get;
export const saveScribeSettings = store.save;

/**
 * Read-only check for the Scribe on/off toggle: absent means enabled; only an
 * explicit `enabled: false` disables Scribe. Never writes or deletes settings.
 */
export function isScribeEnabled(): boolean {
  return store.get().enabled !== false;
}

/**
 * Read-only check for token-spending Scribe synthesis judge runs (#4758 PR B):
 * strictly OFF by default; requires an explicit `synthesisEnabled: true` setting.
 */
export function isScribeSynthesisEnabled(): boolean {
  return store.get().synthesisEnabled === true;
}

/**
 * Read-only check for token-spending Scribe shadow comparison runs (#4758 PR B):
 * strictly OFF by default; requires an explicit `shadowRunsEnabled: true` setting.
 */
export function isScribeShadowRunsEnabled(): boolean {
  return store.get().shadowRunsEnabled === true;
}

export async function updateScribeSettings(
  fn: (current: ScribeSettings) => ScribeSettings,
): Promise<ScribeSettings> {
  return store.update((current) => normalizeScribeSettings(fn(current) as unknown as Record<string, unknown>));
}
