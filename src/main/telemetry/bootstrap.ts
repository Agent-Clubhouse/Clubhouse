/**
 * Telemetry lifecycle (spec §6.7): startup, runtime enable/disable, test
 * event and offline-queue maintenance. Everything is gated behind recorded
 * consent plus an enabled destination in telemetry-settings.json.
 *
 * `initTelemetry()` runs synchronously near the top of main/index.ts. When
 * telemetry is off it reads two small settings files and returns; the SDK
 * chunk is never imported. When on, it starts buffering facade calls and
 * loads the SDK asynchronously so it never blocks `ready`.
 */
import { every } from '../services/timing';
import type { ReplayReport, ReplayRunOptions, TelemetryRuntime } from './types';
import { adoptIdentity, deleteLocalSalt } from './local-salt';
import * as os from 'os';
import { telemetryInstanceId as instanceId } from './instance';
import { app } from 'electron';
import { appLog } from '../services/log-service';
import { ATTR } from '../../shared/telemetry/attributes';
import {
  abortPending,
  beginPending,
  DEFAULT_FLUSH_TIMEOUT_MS,
  getRuntime,
  isExportActive,
  isTelemetryActive,
  setRuntime,
  tel,
} from './facade';
import { restartLocalRecording, syncLocalRecording } from './local-control';
import { isValidIdentity, type TelemetryIdentity } from './ids';
import { deleteOfflineData, getOfflineDir, OFFLINE_PRUNE_INTERVAL_MS, pruneOfflineDir } from './offline';
import { buildResourceAttributes, type ResourceInputs } from './resource';
import { newChromeEnabled } from '../window-chrome';
import { createScrubber } from './scrubber';
import {
  enabledDestinations,
  getTelemetrySettings,
  applyExportGraduation,
  exportPermitted,
  findDestination,
  takeDeveloperRuleSwitchedOff,
  saveDeveloperRuleMigration,
  hasDestinationConfigured,
  migrateLegacySecrets,
  normalizeSampleRate,
  preserveSuspendedFlagFile,
  updateTelemetrySettings,
  withDestination,
  type TelemetrySettings,
} from './settings';
import { readSecrets } from './secret-store';
import type { ExportRecord } from './types';
import { loadSdk } from './lazy-chunks';
import type { SdkDestination } from './destinations/types';
import { getAdapter, resolveEntry } from './destinations/registry';
import { getFramebriarTelemetrySource } from './destinations/framebriar-source';
import { recordingLevel } from './filters';
import type { TelemetryLevel } from '../../shared/telemetry/attributes';
import { TELEMETRY_CONSENT_VERSION, type TelemetryDestinationKind } from '../../shared/telemetry/settings-types';
import { assertTelemetryMutation, currentBoundTelemetryOperation, telemetryLogicalCommit, telemetryTargetFingerprint, withTelemetryMutation, type BoundTelemetryOperation, type TelemetryMutationToken } from './mutation-lock';
import type { SettingsCommitPrecondition } from '../services/settings-store';
import type { DestinationExporters } from './destinations/types';
import { previousSessionVersion, setStartupKind } from './lifecycle';

const LOG_NS = 'core:telemetry';


let starting: Promise<boolean> | null = null;
let scheduledStart: Promise<boolean> | null = null;
let pruneTimer: ReturnType<typeof every> | null = null;
/** Destinations exporting in the current runtime. */
let activeDestinations: Array<{ id: string; kind: TelemetryDestinationKind }> = [];
let activeTargets = new Map<string, string>();
/** Per destination id: why it could not start this time. */
let destinationStartErrors = new Map<string, string>();

let lastStartError: string | undefined;

/**
 * Synchronous pre-check, safe before `ready`: consent is recorded and some
 * enabled destination looks configured. Secrets are decrypted and
 * validated in start(), after `ready`.
 */
export function isTelemetryConfigured(settings: TelemetrySettings = getTelemetrySettings()): boolean {
  return (
    // Consent is recorded before anything is exported. Phase 1 files predate
    // it (consentVersion 0), so those users are asked once in Settings.
    exportPermitted(settings) &&
    hasDestinationConfigured(settings)
  );
}

/** Why the last start failed, in plain words (shown in Settings). */
export function getLastStartError(): string | undefined {
  return lastStartError;
}

export function isRunning(): boolean {
  return getRuntime() !== null;
}

/** Destinations exporting right now, in settings order. */
export function getActiveDestinations(): ReadonlyArray<{ id: string; kind: TelemetryDestinationKind }> {
  return activeDestinations;
}

/** Why an enabled destination is not exporting, if it failed to start. */
export function getDestinationStartError(id: string): string | undefined {
  return destinationStartErrors.get(id);
}

/** The level the SDK records at for these settings: the most verbose enabled destination. */
export function configuredRecordingLevel(settings: TelemetrySettings = getTelemetrySettings()): TelemetryLevel {
  return recordingLevel(enabledDestinations(settings).map((d) => d.level));
}

const START_ERRORS: Record<string, string> = {
  missing_destination: 'No destination is configured.',
  feedback_not_connected: 'Connect Feedback (Settings, Feedback) to send telemetry to the developer.',
  missing_connection_string: 'No connection string is saved.',
  invalid_instrumentation_key: 'The connection string has no valid InstrumentationKey.',
  missing_ingestion_endpoint: 'The connection string has no IngestionEndpoint.',
  not_azure_ingestion_host: 'The ingestion endpoint is not an Application Insights host.',
  https_required: 'The endpoint must use HTTPS (plain HTTP is allowed only for localhost).',
  invalid_url: 'The endpoint is not a valid URL.',
  credentials_in_url: 'The endpoint must not contain a username or password.',
  invalid_header_name: 'A header name is not a valid HTTP token.',
  reserved_header_name: 'A header name is reserved.',
};

export function describeDestinationError(reason: string): string {
  return START_ERRORS[reason] ?? 'The destination is not valid.';
}

function annexRole(): ResourceInputs['annexRole'] {
  try {
    // Lazy: annex-settings is cheap, but keep bootstrap's static graph minimal.
    const { getSettings } = require('../services/annex-settings') as typeof import('../services/annex-settings');
    const s = getSettings();
    if (s.enableServer && s.enableClient) return 'both';
    if (s.enableServer) return 'satellite';
    if (s.enableClient) return 'controller';
  } catch {
    // Settings unreadable: report none.
  }
  return 'none';
}

/**
 * The chrome shell for this session, as the windows were told: always `v2` since
 * the classic layout was retired (#3983). The attribute and its `legacy` value
 * stay for records from earlier versions (docs/chrome-redesign-spec.md §4.1, §8).
 */
export function uiChrome(): ResourceInputs['uiChrome'] {
  return newChromeEnabled() ? 'v2' : 'legacy';
}

/** Ports of Clubhouse's own loopback servers; OTLP must never post into them. */
function clubhousePorts(): number[] {
  const ports: number[] = [];
  const read = (fn: () => number | number[]) => {
    try {
      ports.push(...([] as number[]).concat(fn()));
    } catch {
      // Service not loaded or not listening.
    }
  };
  // Lazy: these services are heavy and only needed when a connection opens.
  read(() => (require('../services/hook-server') as typeof import('../services/hook-server')).getPort());
  read(() => (require('../services/clubhouse-mcp/bridge-server') as typeof import('../services/clubhouse-mcp/bridge-server')).getPort());
  read(() => {
    const status = (require('../services/annex-server') as typeof import('../services/annex-server')).getStatus();
    return [status.port, status.pairingPort];
  });
  return ports;
}

/**
 * Second line of defence behind the consent dialog: never send to a host the
 * user hasn't confirmed. A lone destination with consent on record and no
 * confirmed host yet (a file from before every kind recorded one) is exactly
 * what the user consented to, so it is adopted as confirmed.
 */
export function checkConfirmedHost(confirmedHost: string | undefined, host: string, enabledCount: number): 'ok' | 'adopt' | 'refuse' {
  if (confirmedHost === host) return 'ok';
  if (confirmedHost === undefined && enabledCount === 1) return 'adopt';
  return 'refuse';
}

async function ensureIdentity(settings: TelemetrySettings, precondition?: SettingsCommitPrecondition): Promise<TelemetryIdentity & Pick<TelemetrySettings, 'hashSaltSince'>> {
  if (isValidIdentity(settings)) return { installId: settings.installId, hashSalt: settings.hashSalt, hashSaltSince: settings.hashSaltSince };
  // The local record's salt carries over (#2920): what's recorded keeps its hashes.
  let adoptedSince: number | undefined;
  const identity = await adoptIdentity(async (identity, hashSaltSince) => {
    await updateTelemetrySettings((s) => ({ ...s, ...identity, hashSaltSince }), precondition);
    adoptedSince = hashSaltSince;
  });
  return { ...identity, hashSaltSince: adoptedSince };
}

function startOfflinePrune(): void {
  stopOfflinePrune();
  const prune = () => {
    pruneOfflineDir(getOfflineDir()).catch(() => {});
  };
  prune();
  pruneTimer = every(prune, OFFLINE_PRUNE_INTERVAL_MS);
  pruneTimer.start();
}

function stopOfflinePrune(): void {
  if (pruneTimer) pruneTimer.stop();
  pruneTimer = null;
}

async function start(token: TelemetryMutationToken, bound?: BoundTelemetryOperation): Promise<boolean> {
  if (!isTelemetryConfigured(bound?.settings)) {
    abortPending();
    return false;
  }
  const t0 = Date.now();
  try {
    // safeStorage (the secret store) only works once the app is ready.
    await app.whenReady();
    await migrateLegacySecrets(token).catch((err) => {
      appLog(LOG_NS, 'warn', 'Could not move the Phase 1 telemetry secret to secure storage', {
        meta: { error: bound ? 'bound_migration_failed' : err instanceof Error ? err.message : String(err) },
      });
    });
    const settings = bound?.settings ?? structuredClone(getTelemetrySettings());
    const replayEvidence = captureReplaySettings(settings);
    const secrets = bound?.secrets ?? await readSecrets();
    const check = () => { assertTelemetryMutation(token); bound?.check(); };
    const precondition: SettingsCommitPrecondition = { telemetryMutation: token, prepare: async () => {}, check,
      logicalCommit: commit => telemetryLogicalCommit(token, check, commit) };
    const errors = new Map<string, string>();
    const ctx = { offlineDir: getOfflineDir(), reservedPorts: clubhousePorts };
    // Each enabled destination starts on its own: one that is misconfigured
    // or fails to load never stops the others.
    const enabled = enabledDestinations(settings);
    const adopt: Array<{ id: string; host: string }> = [];
    const built = await Promise.all(enabled.map(async (entry): Promise<SdkDestination | null> => {
      const { adapter, config, validation } = resolveEntry(entry, settings, secrets);
      if (!config || !validation.ok) {
        errors.set(entry.id, describeDestinationError('reason' in validation ? validation.reason : 'missing_destination'));
        return null;
      }
      const hostCheck = checkConfirmedHost(entry.confirmedHost, validation.host, enabled.length);
      if (hostCheck === 'adopt') adopt.push({ id: entry.id, host: validation.host });
      if (hostCheck === 'refuse') {
        errors.set(entry.id, 'The destination host changed or was never confirmed. Turn it off and on again to confirm it.');
        return null;
      }
      try {
        check();
        const exporters = guardBoundExporters(await adapter.createExporters(config, entry, ctx), bound);
        check();
        return {
          id: entry.id,
          kind: entry.kind,
          exporters,
          filter: { level: entry.level, preset: entry.preset },
          copyResourceAttributes: adapter.copyResourceAttributes,
          dropAttributes: adapter.dropAttributes,
          itemAttributes: adapter.itemAttributes,
        };
      } catch (err) {
        errors.set(entry.id, 'This destination failed to start. See the local log for details.');
        appLog(LOG_NS, 'warn', 'Telemetry destination failed to start', {
          meta: { destination: entry.id, error: bound ? 'bound_destination_start_failed' : err instanceof Error ? err.message : String(err) },
        });
        return null;
      }
    }));
    const destinations = built.filter((d): d is SdkDestination => d !== null);
    destinationStartErrors = errors;
    let resolvedSettings = settings;
    for (const { id, host } of adopt) {
      await updateTelemetrySettings((s) => withDestination(s, id, (d) => ({ ...d, confirmedHost: host })), precondition);
      resolvedSettings = withDestination(resolvedSettings, id, (d) => ({ ...d, confirmedHost: host }));
    }
    if (destinations.length === 0) {
      lastStartError = errors.values().next().value ?? describeDestinationError('missing_destination');
      abortPending();
      return false;
    }
    const identity = await ensureIdentity(settings, precondition);
    // Fold in only the writes this startup acknowledged. Generation and overlap
    // evidence still comes from before the first settings/credential wait.
    resolvedSettings = { ...resolvedSettings, ...identity };
    const level = recordingLevel(destinations.map((d) => d.filter.level));
    const { startSdk } = await loadSdk();

    const homeDir = os.homedir();
    let username: string | undefined;
    try {
      username = os.userInfo().username;
    } catch {
      username = undefined;
    }

    check();
    const runtime = startSdk({
      level,
      sampleRate: normalizeSampleRate(settings.sampleRate),
      destinations,
      hashSalt: Buffer.from(identity.hashSalt, 'base64'),
      scrub: createScrubber({ homeDir, username, hostname: os.hostname() }),
      resourceAttributes: buildResourceAttributes({
        appVersion: app.getVersion(),
        isPackaged: app.isPackaged,
        platform: process.platform,
        arch: process.arch,
        osRelease: typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : os.release(),
        nodeVersion: process.versions.node,
        electronVersion: process.versions.electron ?? 'unknown',
        installId: identity.installId,
        instanceId,
        annexRole: annexRole(),
        uiChrome: uiChrome(),
      }),
      diagLog: (lvl, message) => appLog(LOG_NS, lvl, bound ? 'OpenTelemetry: bound export status' : `OpenTelemetry: ${message}`),
      exportLog: (lvl, message, meta) => appLog(LOG_NS, lvl, bound ? 'Bound telemetry export status' : message, bound ? undefined : { meta }),
    });
    rememberReplayRuntime(runtime, replayEvidence, resolvedSettings);
    activeDestinations = destinations.map((d) => ({ id: d.id, kind: d.kind as TelemetryDestinationKind }));
    const resourceSettings = { ...settings, ...identity, hashSaltSince: getTelemetrySettings().hashSaltSince };
    activeTargets = new Map(enabled.filter(d => d.kind !== 'framebriar').map(d => [d.id, targetFingerprint(d.id, resourceSettings, secrets)]));
    // Signals held for Framebriar go to Framebriar only, not to a destination the user turned on meanwhile.
    if (framebriarHoldTimer && !destinations.some((d) => d.kind === 'framebriar')) abortPending();
    endFramebriarHold();
    lastStartError = undefined;
    setRuntime(runtime);
    if (activeDestinations.some((d) => getAdapter(d.kind).usesOfflineQueue)) startOfflinePrune();
    appLog(LOG_NS, 'info', 'Telemetry export started', {
      meta: { destinations: activeDestinations.map((d) => d.id).join(','), level, initMs: Date.now() - t0 },
    });
    return true;
  } catch (err) {
    lastStartError = 'Telemetry failed to start. See the local log for details.';
    abortPending();
    appLog(LOG_NS, 'warn', 'Telemetry unavailable: SDK failed to start', {
      meta: { error: bound ? 'bound_start_failed' : err instanceof Error ? err.message : String(err) },
    });
    return false;
  }
}

function targetFingerprint(id: string, settings: TelemetrySettings, secrets: import('./secret-store').TelemetrySecrets): string {
  const entry = findDestination(settings, id);
  if (!entry) return '';
  const resolved = resolveEntry(entry, settings, secrets);
  if (!resolved.config || !resolved.validation.ok) return '';
  return telemetryTargetFingerprint([entry.kind, resolved.validation.url.href, resolved.config, entry.level, entry.preset, settings.sampleRate,
    settings.installId, settings.hashSalt, settings.hashSaltSince]);
}

/** Read-only evidence: a prior runtime's health must not validate a newer target. */
export function currentExportTargetMatches(id: string, settings: TelemetrySettings, secrets: import('./secret-store').TelemetrySecrets): boolean {
  const target = targetFingerprint(id, settings, secrets);
  return !!target && activeTargets.get(id) === target;
}

/** Constructors capture the immutable target; the export call checks the live operation before dispatch. */
function guardBoundExporters(exporters: DestinationExporters, bound?: BoundTelemetryOperation): DestinationExporters {
  if (!bound) return exporters;
  const protect = <T extends object>(exporter: T): T => new Proxy(exporter, { get(target, key) {
    const value = Reflect.get(target, key);
    if (key === 'export' && typeof value === 'function') return (...args: unknown[]) => {
      try {
        if (!bound.finished) { assertTelemetryMutation(bound.token); bound.check(); }
        else if (!bound.accepted) throw new Error('Telemetry export operation did not complete.');
      } catch {
        const callback = args[1];
        if (typeof callback === 'function') callback({ code: 1, error: new Error('Telemetry export configuration is no longer current.') });
        return;
      }
      return Reflect.apply(value, target, args);
    };
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  return { spanExporter: protect(exporters.spanExporter), metricExporter: protect(exporters.metricExporter), logExporter: protect(exporters.logExporter) };
}

/**
 * Called once, synchronously, at the top of main/index.ts after the userData
 * override. Returns immediately; the SDK loads in the background.
 */
/**
 * The settings writes startup starts and doesn't wait for: the export
 * graduation's save, the developer rule's save, and the Phase 1 secret move
 * after ready. Kept so a test can wait for the real completion, rather than
 * poll a file for a time that depends on how loaded the machine is (#3577).
 */
const startupWrites = new Set<Promise<unknown>>();

function trackStartupWrite<T>(write: Promise<T>): Promise<T> {
  startupWrites.add(write);
  const done = () => { startupWrites.delete(write); };
  write.then(done, done);
  return write;
}

/** Resolves once every startup write begun so far, and any they lead to, has settled (success or not). */
export async function whenStartupWritesSettled(): Promise<void> {
  while (startupWrites.size > 0) await Promise.allSettled([...startupWrites]);
}

/**
 * Move a Phase 1 plaintext secret out of telemetry-settings.json once the app
 * is ready, whatever the settings say: a user who turned telemetry off, or had
 * it switched off when export left Experimental, must not keep the plaintext forever.
 */
export async function migrateLegacySecretsOnReady(): Promise<void> {
  await app.whenReady();
  try {
    if (!getTelemetrySettings().legacyDestination) return;
    if (!(await migrateLegacySecrets())) {
      appLog(LOG_NS, 'warn', 'Secure storage is unavailable: the Phase 1 telemetry secret stays in plaintext in telemetry-settings.json until it is cleared in Settings or storage becomes available');
    }
  } catch (err) {
    appLog(LOG_NS, 'warn', 'Could not move the Phase 1 telemetry secret to secure storage', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
  }
}

/** Log what the graduation did and clear what a switched-off setup leaves behind. Never throws. */
function finishExportGraduation(graduation: NonNullable<ReturnType<typeof applyExportGraduation>>): void {
  appLog(LOG_NS, 'info', 'Telemetry export settings migrated for this install', { meta: { outcome: graduation.outcome } });
  // As turning a destination off does: a queue from before must not be sent if it's turned on again.
  if (graduation.outcome === 'off' || graduation.outcome === 'opted_out') void deleteOfflineData().catch(() => {});
  trackStartupWrite(graduation.saved).catch((err) => {
    // telemetry-exempt: logged; this run uses the migrated settings and the next launch saves again.
    appLog(LOG_NS, 'warn', 'Could not save the telemetry export settings migration', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
  });
}

export function initTelemetry(): void {
  // Before anything reads the settings to decide: local recording's level
  // migration below included, and a Feedback sync can't come sooner.
  const graduation = applyExportGraduation();
  try {
    preserveSuspendedFlagFile();
  } catch (err) {
    // telemetry-exempt: logged; this run stays paused and the next launch tries again. The code only: never the file's contents.
    appLog(LOG_NS, 'warn', 'Could not keep a copy of the unreadable settings file', {
      meta: { code: (err as NodeJS.ErrnoException)?.code ?? 'unknown' },
    });
  }
  // Local recording (spec §6.12) has its own switch and starts synchronously,
  // so startup signals are recorded even with no export destination.
  void syncLocalRecording();
  if (graduation) finishExportGraduation(graduation);
  const developerRuleSaved = saveDeveloperRuleMigration();
  if (developerRuleSaved) {
    trackStartupWrite(developerRuleSaved).catch((err) => {
      // telemetry-exempt: logged; this run uses the migrated settings and the next launch migrates again.
      appLog(LOG_NS, 'warn', 'Could not save the developer destination migration', {
        meta: { error: err instanceof Error ? err.message : String(err) },
      });
    });
  }
  try {
    if (getTelemetrySettings().legacyDestination) void trackStartupWrite(migrateLegacySecretsOnReady());
    if (!isTelemetryConfigured()) {
      const held = awaitingFramebriar(getTelemetrySettings());
      if (held) holdForFramebriar();
      logExportGates(held ? 'held_for_feedback' : 'not_started');
      return;
    }
    logExportGates('starting');
  } catch {
    return;
  }
  beginPending();
  void enableTelemetry();
}

/**
 * One local line at startup with every export gate (#2523): which one stops
 * export, if any, so a quiet install can be explained from its log. Booleans
 * and state names only, never a host, endpoint or token. The developer
 * destination's state isn't here: Feedback restores its enrollment after this
 * runs, so it would always read as not connected. control.ts logs it once a
 * Feedback change syncs it ("Developer destination checked after a Feedback change").
 * Never throws: a logging failure mustn't stop telemetry starting.
 */
function logExportGates(outcome: 'starting' | 'held_for_feedback' | 'not_started'): void {
  try {
    const settings = getTelemetrySettings();
    const consent = settings.consentVersion >= TELEMETRY_CONSENT_VERSION;
    const configured = hasDestinationConfigured(settings);
    appLog(LOG_NS, 'info', 'Telemetry export at startup', {
      meta: {
        outcome,
        blockedBy: outcome === 'starting' ? null : !consent ? 'no_consent' : settings.exportSuspended !== undefined ? 'paused' : !configured ? 'no_destination_configured' : 'unknown',
        consent,
        paused: settings.exportSuspended ?? null,
        enabled: enabledDestinations(settings).map((d) => d.kind),
        configured,
        developerRuleSwitchedOff: takeDeveloperRuleSwitchedOff(),
      },
    });
  } catch {
    // telemetry-exempt: a diagnostic line only; telemetry starts without it.
  }
}

/** How long startup signals wait for Feedback to restore its enrollment (#2522). */
export const FRAMEBRIAR_STARTUP_HOLD_MS = 120_000;
let framebriarHoldTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * The developer destination is the one that would export, and only Feedback
 * is missing: consent recorded, a confirmed host, not switched off by the
 * user. Feedback restores its enrollment long after init (#2522).
 */
function awaitingFramebriar(settings: TelemetrySettings): boolean {
  const entry = findDestination(settings, 'framebriar');
  return !!entry && exportPermitted(settings) && !!entry.confirmedHost && !entry.framebriar?.userOff
    && getFramebriarTelemetrySource()?.() == null;
}

/**
 * Buffer startup signals (app.startup, app.sessions, early exceptions) for
 * Feedback. When it connects, syncFramebriarDestination starts the runtime,
 * which replays them. If it doesn't connect in time, they are dropped, as
 * when any destination fails to start.
 */
function holdForFramebriar(): void {
  beginPending();
  endFramebriarHold();
  framebriarHoldTimer = setTimeout(() => {
    framebriarHoldTimer = null;
    if (!getRuntime() && !starting) abortPending();
  }, FRAMEBRIAR_STARTUP_HOLD_MS);
  framebriarHoldTimer.unref?.();
}

function endFramebriarHold(): void {
  if (framebriarHoldTimer) clearTimeout(framebriarHoldTimer);
  framebriarHoldTimer = null;
}

/**
 * `clubhouse.app.sessions` (spec §4.1). Called from the `ready` handler after
 * the safe-mode decision, so the startup kind is known. Buffered by the
 * facade if the SDK is still loading.
 */
export function recordAppSession(): void {
  if (!isTelemetryActive()) return;
  const settings = getTelemetrySettings();
  const version = app.getVersion();
  // The session record is written whenever signals are produced, export or
  // not, so the startup kind is the same either way (spec §6.12 parity).
  // lastVersion covers files from before the record carried a version.
  const previous = previousSessionVersion() ?? settings.lastVersion;
  const kind =
    process.env.CLUBHOUSE_SAFE_MODE === '1'
      ? 'safe_mode'
      : previous && previous !== version
        ? 'after_update'
        : 'cold';
  setStartupKind(kind);
  tel.count('clubhouse.app.sessions', 1, [ATTR.startupKind(kind)]);
  // Only while exporting: local recording alone never creates
  // telemetry-settings.json or an install id.
  if (isExportActive() && settings.lastVersion !== version) {
    updateTelemetrySettings((s) => ({ ...s, lastVersion: version })).catch(() => {});
  }
}

/** Runtime enable (no restart needed). Resolves true once exporting. */
export async function enableTelemetry(): Promise<boolean> {
  const bound = currentBoundTelemetryOperation();
  const pending = withTelemetryMutation('runtime', async token => {
    if (getRuntime()) return true;
    if (starting) return starting;
    beginPending();
    starting = start(token, bound).finally(() => {
      starting = null;
    });
    const ok = await starting;
    if (ok) emitEnabled();
    return ok;
  }, bound?.token);
  scheduledStart = pending;
  try { return await pending; } finally { if (scheduledStart === pending) scheduledStart = null; }
}

/** `clubhouse.telemetry.enabled`, once per active destination kind (spec §6.11). */
function emitEnabled(): void {
  for (const kind of new Set(activeDestinations.map((d) => d.kind))) {
    tel.event('clubhouse.telemetry.enabled', [ATTR.telemetryDestination(kind)]);
  }
}

/**
 * Runtime disable: send `clubhouse.telemetry.disabled` as the last record,
 * flush (3 s), shut the providers down, stop renderer emission and delete the
 * offline queue. `deleteLocalData` also removes the install id and salt.
 */
async function stopRuntime({ emitDisabled, clearOffline }: { emitDisabled: boolean; clearOffline: boolean }): Promise<void> {
  retireReplayDestinations();
  if (starting) await starting;
  const rt = getRuntime();
  if (rt) {
    if (emitDisabled) rt.event('clubhouse.telemetry.disabled');
    setRuntime(null);
    await rt.shutdown(DEFAULT_FLUSH_TIMEOUT_MS);
  }
  abortPending();
  stopOfflinePrune();
  activeDestinations = [];
  activeTargets = new Map();
  if (clearOffline) await deleteOfflineData().catch(() => {});
}

/**
 * Apply changed settings to a running exporter: flush and shut down the old
 * one, then start with the new settings. `clearOffline` is set when the
 * destination changed, so nothing queued for one destination is ever sent to
 * another (spec §6.8).
 */
export async function restartTelemetry({ clearOffline = false } = {}): Promise<boolean> {
  const bound = currentBoundTelemetryOperation();
  const pending = withTelemetryMutation('runtime', async token => {
    await stopRuntime({ emitDisabled: false, clearOffline });
    if (!isTelemetryConfigured(bound?.settings)) return false;
    beginPending();
    starting = start(token, bound).finally(() => {
      starting = null;
    });
    const ok = await starting;
    if (ok) emitEnabled();
    return ok;
  }, bound?.token);
  scheduledStart = pending;
  try { return await pending; } finally { if (scheduledStart === pending) scheduledStart = null; }
}

export async function disableTelemetry({ deleteLocalData = false } = {}): Promise<void> {
  const bound = currentBoundTelemetryOperation();
  return withTelemetryMutation('runtime', async token => {
    await stopRuntime({ emitDisabled: true, clearOffline: true });
    if (deleteLocalData) {
      await updateTelemetrySettings((s) => {
        const next = { ...s };
        delete next.installId;
        delete next.hashSalt;
        delete next.hashSaltSince;
        return next;
      }, { telemetryMutation: token, prepare: async () => {}, check: () => assertTelemetryMutation(token) });
      deleteLocalSalt();
      // The running local recorder still holds the deleted salt.
      await restartLocalRecording();
    }
  }, bound?.token);
}

export interface TestEventResult {
  ok: boolean;
  reason?: 'not_enabled';
  latencyMs?: number;
  /** Export results for the test's span and event. */
  exports?: ExportRecord[];
}

/**
 * `clubhouse.telemetry.test` (spec §6.8): a span and an event, then a flush.
 * Both carry the target's id in `clubhouse.telemetry.destination`, and the
 * destination filters let them through only to that destination, so each
 * destination's "Send test event" tests just that destination.
 */
export async function sendTestEvent(destinationId: string, timeoutMs = 10_000, binding?: ReplayDestinationBinding): Promise<TestEventResult> {
  if (binding && (binding.destinationId !== destinationId || !binding.isCurrent())) return { ok: false, reason: 'not_enabled' };
  const bound = currentBoundTelemetryOperation();
  return withTelemetryMutation('runtime', async token => {
    if (starting) await starting;
    const rt = binding?.runtime ?? getRuntime();
    const target = activeDestinations.find((d) => d.id === destinationId);
    if (!rt || !target || (binding && !binding.isCurrent())) return { ok: false, reason: 'not_enabled' };
    if (bound) {
      // A first startup may establish identity through its existing fenced save.
      // Otherwise the immutable snapshot's identity must match the actual runtime.
      const established = getTelemetrySettings();
      const expected = isValidIdentity(bound.settings) ? bound.settings : { ...bound.settings, installId: established.installId, hashSalt: established.hashSalt, hashSaltSince: established.hashSaltSince };
      if (activeTargets.get(destinationId) !== targetFingerprint(destinationId, expected, bound.secrets)) return { ok: false, reason: 'not_enabled' };
    }
    // Ids are the kinds today, so the registry's destination enum carries the id.
    const attrs = [ATTR.telemetryDestination(target.id as TelemetryDestinationKind)];
    const t0 = Date.now();
    // Straight to the runtime: a destination check must work under either
    // parity policy, even with local recording off.
    assertTelemetryMutation(token); bound?.check();
    rt.flow('clubhouse.telemetry.test', { attrs }, (): void => undefined);
    rt.event('clubhouse.telemetry.test', attrs);
    await rt.forceFlush(timeoutMs);
    assertTelemetryMutation(token); bound?.check();
    const exports = rt.recentExports(t0).filter((r) => r.signal !== 'metrics' && r.destination === destinationId);
    return { ok: exports.length > 0 && exports.every((r) => r.ok), latencyMs: Date.now() - t0, exports };
  }, bound?.token);
}

/**
 * Send recorded lines to one running destination (#2920 backfill), through the
 * runtime's replay: the record converter, then that destination's own pipeline.
 */
export async function replayToDestination(destinationId: string, lines: readonly string[], opts: ReplayRunOptions = {}, binding?: ReplayDestinationBinding): Promise<ReplayReport> {
  if (binding) {
    const cancelled: ReplayReport = { ok: false, reason: 'cancelled', spans: 0, logs: 0, metricPoints: 0, filtered: 0, skipped: 0 };
    if (binding.destinationId !== destinationId || !binding.isCurrent() || opts.signal?.aborted) return cancelled;
    // No wait or id lookup after the final check. SDK replay retains this runtime's
    // exporters, and checks the combined signal before each exporter enqueue.
    return binding.runtime.replay!(destinationId, lines, {
      ...opts,
      signal: opts.signal ? AbortSignal.any([opts.signal, binding.signal]) : binding.signal,
    });
  }
  if (starting) await starting;
  const rt = getRuntime();
  if (!rt?.replay || !activeDestinations.some((d) => d.id === destinationId)) {
    return { ok: false, reason: 'not_enabled', spans: 0, logs: 0, metricPoints: 0, filtered: 0, skipped: 0 };
  }
  return rt.replay(destinationId, lines, opts);
}

// Shared prerequisite: opaque destination generations also fence delayed Off bookkeeping.
const destinationGenerations = new Map<string, object>();
const destinationChanges = new Map<string, number>();
const replayControllers = new Map<string, Set<AbortController>>();
let replayRuntimeGeneration = 0;

export function destinationGeneration(destinationId: string): object {
  let generation = destinationGenerations.get(destinationId);
  if (!generation) { generation = {}; destinationGenerations.set(destinationId, generation); }
  return generation;
}

export function invalidateDestination(destinationId: string): object {
  const generation = {};
  destinationGenerations.set(destinationId, generation);
  for (const controller of replayControllers.get(destinationId) ?? []) controller.abort();
  replayControllers.delete(destinationId);
  return generation;
}

/** Fence history before either half of a settings/credential replacement can wait. */
export function beginDestinationChange(destinationId: string): () => void {
  invalidateDestination(destinationId);
  const runtime = getRuntime();
  const evidence = runtime && replayRuntimes.get(runtime)?.destinations.get(destinationId);
  if (evidence) evidence.usable = false;
  destinationChanges.set(destinationId, (destinationChanges.get(destinationId) ?? 0) + 1);
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    destinationChanges.set(destinationId, (destinationChanges.get(destinationId) ?? 1) - 1);
  };
}

function retireReplayDestinations(): void {
  replayRuntimeGeneration++;
  for (const controllers of replayControllers.values()) for (const controller of controllers) controller.abort();
  replayControllers.clear();
}

/** Effect settings stay in-process; credential identity uses an opaque generation, never a digest. */
function replaySettingsKey(settings: TelemetrySettings, destinationId: string): string {
  const entry = findDestination(settings, destinationId);
  if (!entry) return '';
  const { backfillProgress: _progress, backfilledThrough: _through, ...destination } = entry;
  return JSON.stringify([destination, settings.consentVersion, settings.exportSuspended, settings.sampleRate,
    settings.installId, settings.hashSalt, settings.hashSaltSince]);
}

function captureReplaySettings(settings: TelemetrySettings) {
  return {
    epoch: replayRuntimeGeneration,
    destinations: new Map(settings.destinations.map((d) => [d.id, {
      generation: destinationGeneration(d.id), key: replaySettingsKey(settings, d.id),
      usable: !destinationChanges.get(d.id),
    }])),
  };
}
type ReplayRuntimeEvidence = ReturnType<typeof captureReplaySettings>;
const replayRuntimes = new WeakMap<TelemetryRuntime, ReplayRuntimeEvidence>();

function rememberReplayRuntime(runtime: TelemetryRuntime, evidence: ReplayRuntimeEvidence, resolvedSettings: TelemetrySettings): void {
  for (const [id, entry] of evidence.destinations) {
    entry.key = replaySettingsKey(resolvedSettings, id);
    entry.usable &&= entry.generation === destinationGeneration(id) && !destinationChanges.get(id);
  }
  replayRuntimes.set(runtime, evidence);
}

export interface ReplayDestinationBinding {
  readonly destinationId: string;
  readonly runtime: TelemetryRuntime;
  readonly generation: object;
  readonly signal: AbortSignal;
  isCurrent(): boolean;
  release(): void;
}

/** A Send captures one resolved runtime, including its fixed exporter credentials. */
export function bindReplayDestination(destinationId: string): ReplayDestinationBinding | null {
  const runtime = getRuntime();
  const evidence = runtime && replayRuntimes.get(runtime);
  const destination = evidence?.destinations.get(destinationId);
  if (!runtime?.replay || !destination?.usable || starting || destinationChanges.get(destinationId)
    || evidence.epoch !== replayRuntimeGeneration || !activeDestinations.some((d) => d.id === destinationId)) return null;
  const generation = destinationGeneration(destinationId);
  const controller = new AbortController();
  const controllers = replayControllers.get(destinationId) ?? new Set<AbortController>();
  replayControllers.set(destinationId, controllers);
  controllers.add(controller);
  const binding: ReplayDestinationBinding = {
    destinationId, runtime, generation, signal: controller.signal,
    isCurrent: () => !controller.signal.aborted && !starting && getRuntime() === runtime
      && evidence.epoch === replayRuntimeGeneration && !destinationChanges.get(destinationId)
      && generation === destinationGeneration(destinationId)
      && destination.key === replaySettingsKey(getTelemetrySettings(), destinationId),
    release: () => { controllers.delete(controller); },
  };
  if (!binding.isCurrent()) { binding.release(); return null; }
  return binding;
}

/** Resolves when an in-flight startup finishes (tests, test event). */
export async function whenStarted(): Promise<boolean> {
  if (scheduledStart) return scheduledStart;
  if (starting) return starting;
  return getRuntime() !== null;
}
