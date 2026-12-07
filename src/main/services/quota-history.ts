/**
 * Recent plan-limit readings, for the burn-rate projection on Settings > Usage
 * (#4788): `usage-quota-history.json`. Per provider and window it holds times,
 * percentages and reset times, under the window's public name. Nothing about the
 * account or login. The readings are never exported or sent anywhere; a paired
 * client's usage and helper-routing reads get only the projections made from them.
 * Readings come from reads that already happen; there is no timer.
 */
import type { QuotaWindow } from '../../shared/helper-routing';
import { quotaWindowKey, sameReset, type QuotaSample } from '../../shared/quota-pace';
import { appLog } from './log-service';
import { outsideRemoteManagementCall } from './remote-management-authority';
import { createSettingsStore } from './settings-store';

/** A little past the longest lookback. */
export const QUOTA_HISTORY_RETENTION_MS = 25 * 60 * 60_000;
/** An unchanged reading closer than this to the last one adds nothing. */
export const QUOTA_HISTORY_MIN_GAP_MS = 5 * 60_000;
export const QUOTA_HISTORY_MAX_SAMPLES = 320;
export const QUOTA_HISTORY_MAX_WINDOWS = 32;
const MAX_KEY_LENGTH = 200;

type ProviderSamples = Record<string, QuotaSample[]>;
interface QuotaHistoryFile { providers: Record<string, ProviderSamples> }

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isSample = (v: unknown): v is QuotaSample => Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));

function normalize(raw: Record<string, unknown>): QuotaHistoryFile {
  const providers: QuotaHistoryFile['providers'] = {};
  for (const [provider, windows] of Object.entries(isObj(raw.providers) ? raw.providers : {})) {
    if (!isObj(windows)) continue;
    providers[provider] = Object.fromEntries(Object.entries(windows).slice(0, QUOTA_HISTORY_MAX_WINDOWS)
      .map(([key, samples]): [string, QuotaSample[]] => [key, Array.isArray(samples) ? samples.filter(isSample).slice(-QUOTA_HISTORY_MAX_SAMPLES) : []])
      .filter(([key, samples]) => key.length <= MAX_KEY_LENGTH && samples.length > 0));
  }
  return { providers };
}

const store = createSettingsStore<QuotaHistoryFile>('usage-quota-history.json', { providers: {} }, normalize);

function failed(what: string, err: unknown): void {
  appLog('core:usage', 'warn', what, { meta: { error: err instanceof Error ? err.name : 'unknown' } });
}

/** Keep what a provider's windows read just now. Never throws, and never waits for the disk. */
export function recordQuotaHistory(providerId: string, windows: readonly QuotaWindow[], now: number = Date.now()): void {
  try {
    const before = store.get().providers;
    const next: ProviderSamples = {};
    const oldest = now - QUOTA_HISTORY_RETENTION_MS;
    for (const [key, samples] of Object.entries(before[providerId] ?? {})) {
      const kept = samples.filter(([at]) => at >= oldest);
      if (kept.length) next[key] = kept;
    }
    let added = false;
    for (const window of windows) {
      const key = quotaWindowKey(window);
      const { usedPercent, resetsAt, asOf } = window;
      if (!key || key.length > MAX_KEY_LENGTH || usedPercent === undefined || resetsAt === undefined) continue;
      if (![usedPercent, resetsAt, asOf].every(Number.isFinite) || asOf < oldest || asOf >= resetsAt) continue;
      const samples = next[key] ?? [];
      const last = samples[samples.length - 1];
      if (last && (asOf <= last[0] || (usedPercent === last[1] && sameReset(resetsAt, last[2]) && asOf - last[0] < QUOTA_HISTORY_MIN_GAP_MS))) continue;
      if (!last && Object.keys(next).length >= QUOTA_HISTORY_MAX_WINDOWS) continue;
      next[key] = [...samples, [asOf, usedPercent, resetsAt] as const].slice(-QUOTA_HISTORY_MAX_SAMPLES);
      added = true;
    }
    if (!added) return;
    // Recording a reading already made, whoever asked for it.
    outsideRemoteManagementCall(() => store.save({ providers: { ...before, [providerId]: next } }))
      // telemetry-exempt: logged; the readings are still held for this run.
      .catch((err: unknown) => failed('Could not save plan-limit readings', err));
  } catch (err) {
    // telemetry-exempt: logged; only a projection goes without this reading.
    failed('Could not keep a plan-limit reading', err);
  }
}

/** A provider's kept readings by window key. Never throws. */
export function quotaHistory(providerId: string): Readonly<Record<string, readonly QuotaSample[]>> {
  try {
    return store.get().providers[providerId] ?? {};
  } catch (err) {
    // telemetry-exempt: logged; the page then shows no projection.
    failed('Could not read plan-limit readings', err);
    return {};
  }
}
