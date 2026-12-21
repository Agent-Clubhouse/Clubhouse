/**
 * Starts and stops local telemetry recording (spec §6.12) from the logging
 * settings, whatever the export settings say. The recorder runs while
 * `enabled` is on and always takes diag lines (#2299); it records the
 * telemetry signals, and is installed in the facade, only while
 * `telemetryRecording` is on too. No OpenTelemetry imports.
 */
import { every } from '../services/timing';
import { randomBytes } from 'crypto';
import { localSalt } from './local-salt';
import * as os from 'os';
import * as path from 'path';
import { app } from 'electron';
import * as logSettings from '../services/log-settings';
import { LOG_RETENTION_TIERS, type LocalTelemetryLevel, type LoggingSettings } from '../../shared/types';
import { TELEMETRY_CONSENT_VERSION } from '../../shared/telemetry/settings-types';
import { getDiagSink, setDiagSink } from './diag-sink';
import { getLocalSink, setLocalSink } from './facade';
import { isValidIdentity } from './ids';
import { createLocalRecorder, type LocalRecorder } from './local-recorder';
import { pruneLogDir, RETENTION_INTERVAL_MS } from './local-retention';
import { readRecordedEvents, type RecordedEvent } from './local-record-reader';
import type { EventName } from '../../shared/telemetry/attributes';
import { createScrubber } from './scrubber';
import { newChromeEnabled } from '../window-chrome';
import { enabledDestinations, getTelemetrySettings } from './settings';

/** The default level: flows and errors; Detailed-only signals (per-IPC spans, tool calls) stay off. */
export const LOCAL_RECORDING_LEVEL: LocalTelemetryLevel = 'standard';

/** The configured local level, which every producer and every exporter follows (spec §6.12). */
export function localRecordingLevel(settings: LoggingSettings = logSettings.getSettings()): LocalTelemetryLevel {
  return settings.telemetryLevel === 'detailed' ? 'detailed' : LOCAL_RECORDING_LEVEL;
}

/**
 * True when export was set up to send Detailed data before the local level
 * existed. These settings have been through the export graduation, so a setup
 * the old experiment gate held back no longer has an enabled destination here.
 */
function exportWasDetailed(): boolean {
  try {
    const t = getTelemetrySettings();
    return (
      t.consentVersion >= TELEMETRY_CONSENT_VERSION &&
      enabledDestinations(t).some((d) => d.level === 'detailed')
    );
  } catch {
    return false;
  }
}

/**
 * One-time migration (#2289): export now sends at most the local level, so
 * an install already exporting at Detailed starts at local Detailed and
 * loses nothing. Runs once per install (persisted marker), whatever the
 * outcome, so a later change by the user is never overridden. Returns the
 * settings to use now; the save is best effort.
 */
export function migrateLocalLevel(settings: LoggingSettings): LoggingSettings {
  if (settings.telemetryLevelMigrated) return settings;
  const patch: Partial<LoggingSettings> = { telemetryLevelMigrated: true };
  if (exportWasDetailed()) patch.telemetryLevel = 'detailed';
  try {
    logSettings.updateSettings((current) => ({ ...current, ...patch })).catch(() => {});
  } catch {
    // Not saved: the migration runs again next start, with the same result.
  }
  return { ...settings, ...patch };
}

let recorder: LocalRecorder | null = null;
let stopping: Promise<void> | null = null;
let retentionTimer: ReturnType<typeof every> | null = null;
let pruning: Promise<unknown> | null = null;
/** Set once retention has run this run, at a recorder start or by runStartupRetention. */
let startupPruned = false;

/** The local log folder: telemetry recordings, and session logs from before v0.42 until retention prunes them. */
export function getLogDir(): string {
  return path.join(app.getPath('home'), '.clubhouse', 'logs');
}

/**
 * Apply the logging retention tier to the log folder (#2298), never touching
 * the files being written. One pass at a time; never throws.
 */
export function runRetention(): Promise<unknown> {
  if (pruning) return pruning;
  const protect = recorder?.files().slice(-1) ?? [];
  let tier = LOG_RETENTION_TIERS.medium;
  try {
    tier = LOG_RETENTION_TIERS[logSettings.getSettings().retention] ?? tier;
  } catch {
    // Unreadable settings: the default tier.
  }
  pruning = pruneLogDir(getLogDir(), tier, { protect })
    .catch((): undefined => undefined)
    .finally(() => {
      pruning = null;
    });
  return pruning;
}

/**
 * Retention once per run at startup, whether or not recording is on, so old
 * files age out for a user who turned logging off (#2313). Skipped when a
 * recorder start has already pruned this run. Async; never throws.
 */
export function runStartupRetention(): void {
  if (startupPruned) return;
  startupPruned = true;
  void runRetention();
}

export function isLocalRecordingWanted(settings: LoggingSettings = logSettings.getSettings()): boolean {
  return settings.enabled !== false && settings.telemetryRecording !== false;
}

/** Diag lines follow `enabled` only (#2299). */
export function isDiagRecordingWanted(settings: LoggingSettings = logSettings.getSettings()): boolean {
  return settings.enabled !== false;
}

/**
 * The install's hash salt when one exists, so local hashes match exported
 * ones. Otherwise a salt for this run only: local recording never creates
 * an install id or writes telemetry-settings.json.
 */
function hashSalt(): Buffer {
  try {
    const s = getTelemetrySettings();
    if (isValidIdentity(s)) return Buffer.from(s.hashSalt, 'base64');
  } catch {
    // Unreadable settings: fall through to the local record's salt.
  }
  // Kept from run to run (#2920), so hashes in older files still mean the same ids.
  return localSalt();
}

function start(level: LocalTelemetryLevel, signals: boolean): void {
  let username: string | undefined;
  try {
    username = os.userInfo().username;
  } catch {
    username = undefined;
  }
  const now = new Date();
  recorder = createLocalRecorder({
    dir: getLogDir(),
    // Milliseconds kept, so a recorder restarted within a second gets its own file.
    fileBase: now.toISOString().replace(/:/g, '-').replace(/Z$/, ''),
    level,
    signals,
    // A diag-only recorder hashes nothing, so it needs no saved salt (#2920).
    hashSalt: signals ? hashSalt() : randomBytes(32),
    scrub: createScrubber({ homeDir: os.homedir(), username, hostname: os.hostname() }),
    session: { appVersion: app.getVersion(), platform: process.platform, arch: process.arch, uiChrome: newChromeEnabled() ? 'v2' : 'legacy' },
    onRotate: () => void runRetention(),
  });
  if (signals) setLocalSink(recorder);
  setDiagSink(recorder);
  // Once when recording starts, then hourly while recording, so a run that lasts days is pruned as it goes.
  retentionTimer = every(() => void runRetention(), RETENTION_INTERVAL_MS);
  retentionTimer.start();
  startupPruned = true;
  void runRetention();
}

/** Take the recorder out of use. Its sinks stay installed until the caller moves them. */
function detach(): LocalRecorder | null {
  const r = recorder;
  recorder = null;
  if (retentionTimer) retentionTimer.stop();
  retentionTimer = null;
  return r;
}

/** Remove the recorder's sinks, where nothing has taken them over, and let it write out what it holds. */
async function retire(r: LocalRecorder): Promise<void> {
  if (getLocalSink() === r) setLocalSink(null);
  if (getDiagSink() === r) setDiagSink(null);
  await r.stop().catch(() => {});
}

async function stop(): Promise<void> {
  const r = detach();
  if (r) await retire(r);
}

/**
 * Swap in a new recorder with no moment without one, so no line is lost
 * (#2407): the new one takes the sinks before the old one stops.
 */
async function replace(level: LocalTelemetryLevel, signals: boolean): Promise<void> {
  const old = detach();
  try {
    start(level, signals);
  } finally {
    if (old) await retire(old);
  }
}

/**
 * Bring recording in line with the logging settings. Safe to call at any
 * time, before `ready` included; never throws.
 */
export async function syncLocalRecording(settings?: LoggingSettings): Promise<void> {
  await apply(settings, false);
}

/** `fresh` replaces a running recorder even when the settings it was started with still hold. */
async function apply(settings: LoggingSettings | undefined, fresh: boolean): Promise<void> {
  try {
    if (stopping) await stopping;
    const current = migrateLocalLevel(settings ?? logSettings.getSettings());
    const wanted = isDiagRecordingWanted(current);
    const signals = isLocalRecordingWanted(current);
    const level = localRecordingLevel(current);
    // Signals turning on or off, or a level change while recording them, starts a new recorder (and file).
    if (recorder && (fresh || !wanted || recorder.signals !== signals || (signals && recorder.level !== level))) {
      stopping = (wanted ? replace(level, signals) : stop()).finally(() => {
        stopping = null;
      });
      await stopping;
    } else if (wanted && !recorder) {
      start(level, signals);
    }
  } catch {
    // Local recording must never break startup or a settings save.
  }
}

/**
 * Start a fresh recorder (new file, current hash salt) if one is running.
 * Used after "Delete local telemetry data" removed the salt.
 */
export async function restartLocalRecording(): Promise<void> {
  try {
    if (stopping) await stopping;
    if (!recorder) return;
    await apply(undefined, true);
  } catch {
    // Never break the settings action.
  }
}

/**
 * The salt the running recorder hashes ids with (#2920), so a reader can match a
 * known id to its hash. None while signals aren't recorded. Never creates one.
 */
export function localRecordSalt(): Buffer | undefined {
  return recorder?.signals ? recorder.hashSalt : undefined;
}

/**
 * The newest recorded events of one name, newest first (#2920). Queued lines are
 * written first (without ending the metric window), so a call reads what was just
 * recorded. Empty while signals aren't recorded, as the setting says.
 */
export async function readLocalEvents(name: EventName, limit: number): Promise<RecordedEvent[]> {
  if (!recorder?.signals) return [];
  try {
    await recorder.flushQueued();
  } catch {
    // Read what's on disk.
  }
  return readRecordedEvents(getLogDir(), name, limit);
}

/** Test-only reset. */
export async function _resetLocalRecordingForTests(): Promise<void> {
  await stop();
  stopping = null;
  startupPruned = false;
}
