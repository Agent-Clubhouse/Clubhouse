/**
 * User-configurable Scribe storage cap settings (#4754).
 *
 * Defaults:
 * - Raw events & snapshots: 50 MB total (user-configurable & expandable)
 * - Episodes: 20 MB total (user-configurable & expandable)
 *
 * Sensible defaults apply only when a field is absent or invalid; saved user
 * values are never overwritten on load.
 */

import { createSettingsStore } from '../settings-store';

export const DEFAULT_SCRIBE_RAW_MAX_BYTES = 50 * 1024 * 1024; // 50 MB
export const DEFAULT_SCRIBE_EPISODES_MAX_BYTES = 20 * 1024 * 1024; // 20 MB
export const MIN_SCRIBE_CAP_BYTES = 1 * 1024 * 1024; // 1 MB
export const MAX_SCRIBE_RAW_CAP_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB
export const MAX_SCRIBE_EPISODES_CAP_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB

export interface ScribeSettings {
  /** Optional user on/off toggle for Scribe; absent means enabled (#4878). */
  enabled?: boolean;
  /** Opt-in toggle for autonomous Dispatcher-initiated synthesis judge runs; off by default (#4758). */
  synthesisEnabled?: boolean;
  /** Opt-in toggle for Dispatcher-initiated budget-capped shadow runs; off by default (#4758). */
  shadowRunsEnabled?: boolean;
  /** Total byte budget for `<baseDir>/scribe/raw/`. Default: 50 MB. */
  rawMaxBytes: number;
  /** Total byte budget for `<baseDir>/scribe/episodes/`. Default: 20 MB. */
  episodesMaxBytes: number;
  /** Optional explicit per-scribe soft unconsumed raw budget override in bytes. */
  perScribeSoftRawBytes?: number;
}

export const DEFAULT_SCRIBE_SETTINGS: ScribeSettings = {
  rawMaxBytes: DEFAULT_SCRIBE_RAW_MAX_BYTES,
  episodesMaxBytes: DEFAULT_SCRIBE_EPISODES_MAX_BYTES,
};

function sanitizeCap(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const rounded = Math.floor(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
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
  const out: ScribeSettings = { rawMaxBytes, episodesMaxBytes };
  if (typeof raw.enabled === 'boolean') {
    out.enabled = raw.enabled;
  }
  if (typeof raw.synthesisEnabled === 'boolean') {
    out.synthesisEnabled = raw.synthesisEnabled;
  }
  if (typeof raw.shadowRunsEnabled === 'boolean') {
    out.shadowRunsEnabled = raw.shadowRunsEnabled;
  }
  if (typeof raw.perScribeSoftRawBytes === 'number' && Number.isFinite(raw.perScribeSoftRawBytes) && raw.perScribeSoftRawBytes >= MIN_SCRIBE_CAP_BYTES) {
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
      keys: ['enabled', 'synthesisEnabled', 'shadowRunsEnabled', 'rawMaxBytes', 'episodesMaxBytes', 'perScribeSoftRawBytes'],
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
 * Read-only check for autonomous synthesis judge runs (#4758): strictly OFF by
 * default; requires an explicit `synthesisEnabled: true` setting.
 */
export function isScribeSynthesisEnabled(): boolean {
  return store.get().synthesisEnabled === true;
}

/**
 * Read-only check for opt-in shadow runs (#4758): strictly OFF by default;
 * requires an explicit `shadowRunsEnabled: true` setting.
 */
export function isScribeShadowRunsEnabled(): boolean {
  return store.get().shadowRunsEnabled === true;
}

export async function updateScribeSettings(
  fn: (current: ScribeSettings) => ScribeSettings,
): Promise<ScribeSettings> {
  return store.update((current) => normalizeScribeSettings(fn(current) as unknown as Record<string, unknown>));
}
