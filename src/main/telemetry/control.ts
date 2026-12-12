import type { SettingsCommitPrecondition } from '../services/settings-store';
/**
 * Settings actions behind window.clubhouse.telemetrySettings (spec §6.8,
 * §6.11). Every action validates here, in main; the renderer is not trusted,
 * and it only ever receives a masked TelemetryStatus.
 *
 * Several destinations can be enabled at once, each with its own switch,
 * level and preset. Consent names every host that will receive data.
 */
import { captureDestinationDisabled, dismissBackfill, noteDestinationDisabled, noteDestinationEnabled } from './backfill';
import { restartLocalRecording } from './local-control';
import { deleteLocalSalt } from './local-salt';
import { app } from 'electron';
import {
  TELEMETRY_CONSENT_VERSION,
  TELEMETRY_FILTER_PRESETS,
  type OtlpHeaderInput,
  type OtlpTemporality,
  type TelemetryAcknowledgements,
  type TelemetryActionResult,
  type TelemetryConfirmation,
  type TelemetryDestinationEntry,
  type TelemetryDestinationHealth,
  type TelemetryDestinationStatus,
  type TelemetryEnableResult,
  type TelemetryFilterPreset,
  type TelemetryPreviewItem,
  type TelemetryStatus,
  type TelemetryTestReport,
} from '../../shared/telemetry/settings-types';
import { TELEMETRY_LEVELS, type TelemetryLevel } from '../../shared/telemetry/attributes';
import {
  beginDestinationChange,
  describeDestinationError,
  disableTelemetry,
  enableTelemetry,
  getActiveDestinations,
  getDestinationStartError,
  getLastStartError,
  invalidateDestination,
  isRunning,
  restartTelemetry,
  sendTestEvent,
} from './bootstrap';
import { getAdapter, resolveEntry } from './destinations/registry';
import { getRuntime } from './facade';
import { createIdentity } from './ids';
import { countOfflineItems, deleteOfflineData, getOfflineDir } from './offline';
import {
  getSecureStorageState,
  readSecrets,
  updateSecrets,
  type SecretCommitPrecondition,
  type TelemetrySecrets,
} from './secret-store';
import {
  developerDestinationBlocker,
  enabledDestinations,
  exportPermitted,
  findDestination,
  getTelemetrySettings,
  HEADER_TOKEN_RE,
  legacySecrets,
  migrateLegacySecrets,
  parseConnectionString,
  recordExportOptIn,
  RESERVED_HEADERS,
  suspendedFlagFileCopy,
  updateTelemetrySettings,
  validateDestination,
  withDestination,
  withoutIdleSuspension,
  type TelemetrySettings,
} from './settings';
import type { ExportRecord } from './types';
import { getBoundFramebriarSession, getFramebriarTelemetrySource, onFramebriarConnectionChanged } from './destinations/framebriar-source';
import { appLog } from '../services/log-service';

const last4 = (value: string): string => value.slice(-4);

/** The repo's tsconfig isn't strict, so `!v.ok` doesn't narrow the union. */
function invalidReason(v: ReturnType<typeof validateDestination>): string | undefined {
  return 'reason' in v ? v.reason : undefined;
}

async function prepare(): Promise<{ settings: TelemetrySettings; secrets: TelemetrySecrets }> {
  await app.whenReady();
  await migrateLegacySecrets().catch(() => false);
  return { settings: getTelemetrySettings(), secrets: await readSecrets() };
}

function hostOf(entry: TelemetryDestinationEntry, settings: TelemetrySettings, secrets: TelemetrySecrets): string | undefined {
  const { validation } = resolveEntry(entry, settings, secrets);
  return 'host' in validation ? validation.host : undefined;
}

export function describeTestFailure(record: ExportRecord, kind: TelemetryDestinationEntry['kind']): string {
  const specific = getAdapter(kind).describeFailure?.(record);
  if (specific) return specific;
  const s = record.httpStatus;
  const code = record.errorCode ?? '';
  if (s === 401 || s === 403) return `Rejected (HTTP ${s}). Check the headers.`;
  if (s === 404) return 'Not found (HTTP 404). Check the base path: Clubhouse appends /v1/traces, /v1/metrics and /v1/logs.';
  if (s === 415) return 'Rejected (HTTP 415). This backend does not accept OTLP over HTTP/JSON.';
  if (s !== undefined) return `Rejected (HTTP ${s}).`;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'Could not resolve the host. Check the address and any proxy settings.';
  if (code === 'ECONNREFUSED') return 'Connection refused. Is the collector running?';
  if (/CERT|SSL|TLS/i.test(code) || /certificate|tls/i.test(record.errorMessage ?? '')) {
    return 'The TLS connection failed. Check the endpoint certificate.';
  }
  return record.errorMessage ? `Export failed: ${record.errorMessage}` : 'Export failed.';
}

function healthOf(entry: TelemetryDestinationEntry, consented: boolean, paused: boolean): TelemetryDestinationHealth {
  if (!entry.enabled || !consented || paused) return { state: 'off' };
  const active = getActiveDestinations().some((d) => d.id === entry.id);
  if (!active) {
    const message = getDestinationStartError(entry.id) ?? (isRunning() ? undefined : getLastStartError());
    return message ? { state: 'error', message } : { state: 'pending' };
  }
  const h = getRuntime()?.destinationHealth()[entry.id];
  if (!h) return { state: 'pending' };
  if (h.lastFailure) {
    return { state: 'failing', lastSuccessAt: h.lastSuccessAt, lastFailureAt: h.lastFailureAt, message: describeTestFailure(h.lastFailure, entry.kind) };
  }
  return { state: h.lastSuccessAt ? 'ok' : 'pending', lastSuccessAt: h.lastSuccessAt, lastFailureAt: h.lastFailureAt };
}

export async function getStatus(): Promise<TelemetryStatus> {
  const { settings, secrets } = await prepare();
  const consented = settings.consentVersion >= TELEMETRY_CONSENT_VERSION;
  const azureEntry = findDestination(settings, 'azure');
  const otlpEntry = findDestination(settings, 'otlp');
  const merged: TelemetrySecrets = { ...legacySecrets(settings), ...secrets };
  const azureCs = merged.connectionString;
  const parts = azureCs ? parseConnectionString(azureCs) : {};
  let azureHost: string | undefined;
  try {
    azureHost = parts.ingestionendpoint ? new URL(parts.ingestionendpoint).host : undefined;
  } catch {
    azureHost = undefined;
  }
  const otlp = otlpEntry?.otlp ?? { endpoint: '', headerNames: [], temporality: 'cumulative' as OtlpTemporality };
  let otlpHost: string | undefined;
  try {
    otlpHost = otlp.endpoint ? new URL(otlp.endpoint).host : undefined;
  } catch {
    otlpHost = undefined;
  }
  const headerValues: Record<string, string> = merged.otlpHeaders ?? {};
  const active = new Set(getActiveDestinations().map((d) => d.id));
  const destinations: TelemetryDestinationStatus[] = settings.destinations.map((entry) => {
    const { config } = resolveEntry(entry, settings, secrets);
    return {
      id: entry.id,
      kind: entry.kind,
      label: getAdapter(entry.kind).label,
      enabled: entry.enabled && consented,
      level: entry.level,
      preset: entry.preset,
      configured: config !== null,
      host: hostOf(entry, settings, secrets),
      active: active.has(entry.id),
      health: healthOf(entry, consented, settings.exportSuspended !== undefined),
      offlineQueue: getAdapter(entry.kind).usesOfflineQueue === true,
      ...(entry.kind === 'framebriar' ? { userOff: entry.framebriar?.userOff === true } : {}),
    };
  });
  const anyEnabled = destinations.some((d) => d.enabled);
  return {
    exportPaused: settings.exportSuspended !== undefined,
    pausedFileCopy: settings.exportSuspended !== undefined ? suspendedFlagFileCopy() : undefined,
    // A Phase 1 file can be enabled without recorded consent; it isn't
    // exporting, so show it as off until the user turns it on (and consents).
    enabled: anyEnabled,
    running: isRunning(),
    destinations,
    sampleRate: settings.sampleRate,
    azure: {
      configured: !!azureCs,
      ikeyLast4: parts.instrumentationkey ? last4(parts.instrumentationkey) : undefined,
      host: azureHost,
    },
    otlp: {
      configured: !!otlp.endpoint,
      endpoint: otlp.endpoint,
      host: otlpHost,
      headers: otlp.headerNames.map((name) => ({ name, last4: last4(headerValues[name] ?? '') })),
      confirmedHost: otlpEntry?.confirmedHost,
      temporality: otlp.temporality,
    },
    installId: settings.installId,
    consentAccepted: consented,
    secureStorage: await getSecureStorageState(),
    weakStorageAccepted: settings.weakStorageAccepted === true,
    offlineItems: azureEntry ? await countOfflineItems(getOfflineDir()) : 0,
    lastError: anyEnabled && !isRunning() ? getLastStartError() : undefined,
  };
}

async function fail(reason: string, message: string): Promise<TelemetryActionResult> {
  return { ok: false, reason, message, status: await getStatus() };
}

async function done(): Promise<TelemetryActionResult> {
  return { ok: true, status: await getStatus() };
}

/**
 * Bring the running exporter in line with the settings: stop when nothing is
 * enabled, start when something newly is, restart otherwise. `clearOffline`
 * drops Azure's queue (its resource changed or it was turned off), so nothing
 * queued for one resource is ever sent to another (spec §6.8).
 */
async function applyRuntime({ clearOffline = false } = {}): Promise<boolean> {
  const settings = getTelemetrySettings();
  if (enabledDestinations(settings).length === 0 || !exportPermitted(settings)) {
    if (isRunning()) await disableTelemetry();
    else if (clearOffline) await deleteOfflineData().catch(() => {});
    return true;
  }
  if (isRunning()) return restartTelemetry({ clearOffline });
  if (clearOffline) await deleteOfflineData().catch(() => {});
  return enableTelemetry();
}

/** Secure storage gate shared by both secret-saving actions. */
async function storageGate(
  ack: TelemetryAcknowledgements | undefined,
  settings: TelemetrySettings,
): Promise<'unavailable' | 'needs_weak_storage' | 'weak_ok' | 'ok'> {
  const state = await getSecureStorageState();
  if (state === 'unavailable') return 'unavailable';
  if (state === 'weak' && !settings.weakStorageAccepted) {
    return ack?.weakStorage ? 'weak_ok' : 'needs_weak_storage';
  }
  return 'ok';
}

const BARE_IKEY_RE = /^\s*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\s*$/i;

export interface TelemetrySecretAndSettingsPreconditions {
  secret: SecretCommitPrecondition;
  settings: SettingsCommitPrecondition;
}

export async function saveAzureConnectionString(
  connectionString: string,
  ack?: TelemetryAcknowledgements,
  preconditions?: TelemetrySecretAndSettingsPreconditions,
): Promise<TelemetryEnableResult> {
  preconditions?.secret.check();
  const { settings } = await prepare();
  if (BARE_IKEY_RE.test(connectionString)) {
    return fail('bare_instrumentation_key', 'Paste the full connection string. Ingestion with only an instrumentation key was retired in 2025.');
  }
  const reason = invalidReason(validateDestination({ kind: 'azure', connectionString: connectionString.trim() }));
  if (reason) {
    const extra = reason === 'not_azure_ingestion_host' ? ' Use Other destinations (OTLP) for any other backend.' : '';
    return fail(reason, describeDestinationError(reason) + extra);
  }
  const storage = await storageGate(ack, settings);
  if (storage === 'unavailable') {
    return fail('secure_storage_unavailable', 'Secure storage is not available on this system, so secrets cannot be saved.');
  }
  // A different ingestion host on an enabled destination is a new recipient:
  // confirm it before anything is sent there.
  const validation = validateDestination({ kind: 'azure', connectionString: connectionString.trim() });
  const host = 'host' in validation ? validation.host : undefined;
  const azure = findDestination(settings, 'azure');
  const azureActive = azure?.enabled === true && settings.consentVersion >= TELEMETRY_CONSENT_VERSION;
  const needs: TelemetryConfirmation[] = [];
  if (storage === 'needs_weak_storage') needs.push('weak_storage');
  const needsDestination = !!(azureActive && host && host !== azure?.confirmedHost && ack?.host !== host);
  if (needsDestination) needs.push('destination');
  if (needs.length) {
    return {
      ok: false,
      reason: 'needs_confirmation',
      needs,
      ...(needsDestination && host ? { host, hosts: [host] } : {}),
      status: await getStatus(),
    };
  }
  preconditions?.secret.check();
  const finishChange = beginDestinationChange('azure');
  try {
    const saveSecret = (s: TelemetrySecrets) => ({ ...s, connectionString: connectionString.trim() });
    await (preconditions ? updateSecrets(saveSecret, preconditions.secret) : updateSecrets(saveSecret));
    if (storage === 'weak_ok') {
      const acceptWeak = (s: TelemetrySettings) => ({ ...s, weakStorageAccepted: true });
      await (preconditions ? updateTelemetrySettings(acceptWeak, preconditions.settings) : updateTelemetrySettings(acceptWeak));
    }
    if (azureActive && host) {
      const confirmHost = (s: TelemetrySettings) => withDestination(s, 'azure', (d) => ({ ...d, confirmedHost: host }));
      await (preconditions ? updateTelemetrySettings(confirmHost, preconditions.settings) : updateTelemetrySettings(confirmHost));
    }
  } finally {
    finishChange();
  }
  // A new resource: nothing queued for the old one may be sent to it.
  if (isRunning() && azure?.enabled) await restartTelemetry({ clearOffline: true });
  return done();
}

/**
 * Clearing must also remove a not-yet-migrated Phase 1 plaintext secret
 * (it stays in the file when secure storage is unavailable).
 */
async function dropLegacyDestination(kind: TelemetryDestinationEntry['kind']): Promise<void> {
  const legacy = getTelemetrySettings().legacyDestination;
  if (!legacy || (legacy.kind === 'otlp' ? 'otlp' : 'azure') !== kind) return;
  await updateTelemetrySettings((s) => {
    const next = { ...s };
    delete next.legacyDestination;
    return next;
  });
}

export async function clearAzureConnectionString(
  preconditions?: TelemetrySecretAndSettingsPreconditions,
): Promise<TelemetryActionResult> {
  preconditions?.settings.check();
  const { settings } = await prepare();
  preconditions?.settings.check();
  const disableAzure = (s: TelemetrySettings) => withFramebriarFollowing(withDestination(s, 'azure', (d) => ({ ...d, enabled: false, confirmedHost: undefined })));
  await (preconditions ? updateTelemetrySettings(disableAzure, preconditions.settings) : updateTelemetrySettings(disableAzure));
  const clearSecret = (s: TelemetrySecrets): TelemetrySecrets => ({ ...s, connectionString: undefined });
  await (preconditions ? updateSecrets(clearSecret, preconditions.secret) : updateSecrets(clearSecret));
  await dropLegacyDestination('azure');
  await applyRuntime({ clearOffline: true });
  await noteTurnedOff(settings, 'azure');
  return done();
}

export interface OtlpConfigInput {
  endpoint: string;
  headers: OtlpHeaderInput[];
}

export async function saveOtlpConfig(
  input: OtlpConfigInput,
  ack?: TelemetryAcknowledgements,
  preconditions?: TelemetrySecretAndSettingsPreconditions,
): Promise<TelemetryEnableResult> {
  preconditions?.secret.check();
  const { settings, secrets } = await prepare();
  const entry = findDestination(settings, 'otlp');
  const names = input.headers.map((h) => h.name.trim());
  if (new Set(names.map((n) => n.toLowerCase())).size !== names.length) {
    return fail('duplicate_header_name', 'Each header name can be used only once.');
  }
  for (const name of names) {
    if (!HEADER_TOKEN_RE.test(name)) return fail('invalid_header_name', `"${name}" is not a valid header name.`);
    if (RESERVED_HEADERS.has(name.toLowerCase())) return fail('reserved_header_name', `"${name}" is set by Clubhouse and can't be overridden.`);
  }
  const values: Record<string, string> = {};
  input.headers.forEach((h, i) => {
    const value = h.value ?? secrets.otlpHeaders?.[names[i]];
    if (typeof value === 'string') values[names[i]] = value;
  });
  const missing = names.find((n) => values[n] === undefined);
  if (missing) return fail('missing_header_value', `Enter a value for the "${missing}" header.`);

  const endpoint = input.endpoint.trim();
  const validation = validateDestination({ kind: 'otlp', endpoint, headers: values });
  const reason = invalidReason(validation);
  if (reason || !('host' in validation)) return fail(reason ?? 'invalid_url', describeDestinationError(reason ?? 'invalid_url'));

  let acceptWeakStorage = false;
  const needs: TelemetryConfirmation[] = [];
  if (Object.keys(values).length > 0) {
    const storage = await storageGate(ack, settings);
    if (storage === 'unavailable') {
      return fail('secure_storage_unavailable', 'Secure storage is not available on this system, so secrets cannot be saved.');
    }
    if (storage === 'needs_weak_storage') needs.push('weak_storage');
    else if (storage === 'weak_ok') acceptWeakStorage = true;
  }

  // Changing the host of a running OTLP export needs a fresh confirmation.
  const hostChanged = validation.host !== entry?.confirmedHost;
  const activeOtlp = entry?.enabled === true && settings.consentVersion >= TELEMETRY_CONSENT_VERSION;
  const needsDestination = activeOtlp && hostChanged && ack?.host !== validation.host;
  if (needsDestination) needs.push('destination');
  if (needs.length) {
    return {
      ok: false,
      reason: 'needs_confirmation',
      needs,
      ...(needsDestination ? { host: validation.host, hosts: [validation.host] } : {}),
      status: await getStatus(),
    };
  }

  preconditions?.secret.check();
  const finishChange = beginDestinationChange('otlp');
  try {
    const saveHeaders = (s: TelemetrySecrets) => ({ ...s, otlpHeaders: Object.keys(values).length ? values : undefined });
    await (preconditions ? updateSecrets(saveHeaders, preconditions.secret) : updateSecrets(saveHeaders));
    const saveSettings = (s: TelemetrySettings) => withDestination(
      acceptWeakStorage ? { ...s, weakStorageAccepted: true } : s,
      'otlp',
      (d) => ({
        ...d,
        otlp: { endpoint, headerNames: names, temporality: d.otlp?.temporality ?? 'cumulative' },
        confirmedHost: ack?.host === validation.host ? validation.host : d.confirmedHost,
      }),
    );
    await (preconditions ? updateTelemetrySettings(saveSettings, preconditions.settings) : updateTelemetrySettings(saveSettings));
  } finally {
    finishChange();
  }
  if (activeOtlp && isRunning()) await restartTelemetry();
  return done();
}

export async function clearOtlpConfig(
  preconditions?: TelemetrySecretAndSettingsPreconditions,
): Promise<TelemetryActionResult> {
  preconditions?.secret.check();
  const { settings } = await prepare();
  preconditions?.secret.check();
  const clearHeaders = (s: TelemetrySecrets): TelemetrySecrets => ({ ...s, otlpHeaders: undefined });
  await (preconditions ? updateSecrets(clearHeaders, preconditions.secret) : updateSecrets(clearHeaders));
  const clearSettings = (s: TelemetrySettings) => withFramebriarFollowing(withDestination(s, 'otlp', (d) => ({
    ...d,
    enabled: false,
    otlp: { endpoint: '', headerNames: [], temporality: d.otlp?.temporality ?? 'cumulative' },
    confirmedHost: undefined,
  })));
  await (preconditions ? updateTelemetrySettings(clearSettings, preconditions.settings) : updateTelemetrySettings(clearSettings));
  await dropLegacyDestination('otlp');
  await applyRuntime();
  await noteTurnedOff(settings, 'otlp');
  return done();
}

/**
 * A destination that was on is now off, and its runtime has stopped (#2920): what it
 * was sent live counts as sent. Taken after the stop, so anything emitted while it
 * stopped isn't offered again.
 */
async function noteTurnedOff(before: TelemetrySettings, destinationId: string): Promise<void> {
  if (findDestination(before, destinationId)?.enabled) await noteDestinationDisabled(destinationId);
  else dismissBackfill(destinationId);
}

/**
 * Turn one destination on or off; the others keep running. Turning one on
 * asks (via `needs`) for consent the first time, naming every host that will
 * then receive data; for a user-entered host on first use or after it
 * changed; and for weak secret storage. The renderer repeats the call with
 * `ack` once the user confirms.
 */
export interface TelemetryChoicePreconditions {
  settings: SettingsCommitPrecondition;
  optIn: SettingsCommitPrecondition;
  afterOptIn(): void;
  /** Main-only: drain after releasing the settings mutation holder. */
  deferDisabledBookkeeping?(finish: () => Promise<void>): void;
}
export async function setEnabled(
  destinationId: string,
  enabled: boolean,
  ack: TelemetryAcknowledgements = {},
  preconditions?: TelemetryChoicePreconditions,
): Promise<TelemetryEnableResult> {
  preconditions?.settings.check();
  const { settings, secrets } = await prepare();
  preconditions?.settings.check();
  const entry = findDestination(settings, destinationId);
  if (!entry) return fail('unknown_destination', 'Unknown destination.');
  if (!enabled) {
    // Capture the exact generation and run before a settings/runtime await can
    // replace them. The ticket never resolves a newer run by destination ID.
    const stoppedRuntime = getRuntime();
    const disabled = captureDestinationDisabled(destinationId, { destination: entry, runtime: stoppedRuntime });
    const clearOffline = getAdapter(entry.kind).usesOfflineQueue === true;
    const before = enabledIds(settings);
    const next = await updateTelemetrySettings((s) => withFramebriarFollowing(withDestination(s, destinationId, (d) => ({
      ...d,
      enabled: false,
      // An explicit Off sticks: the Feedback link never turns it back on.
      ...(d.kind === 'framebriar' ? { framebriar: { userOff: true } } : {}),
    }))), preconditions?.settings);
    // The committed choice owns its runtime effects, even if the requesting socket closes.
    // Nothing changed (e.g. "Not now" while it was already off): no restart.
    let stopped = stoppedRuntime === null;
    try {
      if (clearOffline || enabledIds(next) !== before) await applyRuntime({ clearOffline });
      stopped = true;
    } finally {
      // A shutdown can fail after detaching the old runtime. Its captured work
      // still belongs to that stop, including when a later action is cancelled.
      if (disabled && (stopped || getRuntime() !== stoppedRuntime)) {
        const stoppedAt = Date.now();
        const finish = () => disabled.finish(stoppedAt);
        if (preconditions?.deferDisabledBookkeeping) preconditions.deferDisabledBookkeeping(finish);
        else await finish();
      }
    }
    return done();
  }
  if (settings.exportSuspended !== undefined) return fail('export_paused', 'Telemetry export is paused. Choose Resume first.');

  const { config, validation } = resolveEntry(entry, settings, secrets);
  if (!config || !('host' in validation)) {
    return fail('not_configured', NOT_CONFIGURED[entry.kind]);
  }

  const consented = settings.consentVersion >= TELEMETRY_CONSENT_VERSION;
  // Framebriar will follow this destination on while Feedback is connected; if its
  // host isn't confirmed yet, this dialog names it and confirms it too.
  const followHost = entry.kind !== 'framebriar' ? framebriarFollowHost(settings) : undefined;
  const followNeedsConfirm = !!followHost && findDestination(settings, 'framebriar')?.confirmedHost !== followHost;
  const followConfirmed = followNeedsConfirm && ack.followHost === followHost;
  // Everything that will be sending once this is confirmed: other enabled
  // destinations start too if consent is only being given now.
  const hosts = [
    ...enabledDestinations(settings).filter((d) => d.id !== destinationId).map((d) => hostOf(d, settings, secrets)),
    validation.host,
    // Framebriar comes on with export while Feedback is connected: name it too.
    ...(followHost ? [followHost] : []),
  ].filter((h): h is string => !!h);

  const needs: TelemetryConfirmation[] = [];
  if (!consented && !ack.consent) needs.push('consent');
  const hostConfirmed = ack.host === validation.host;
  // Every kind's host is confirmed before it receives anything: on first use,
  // after it changed, and always when another destination is already on, so
  // adding a second destination never starts sending without a dialog.
  const othersEnabled = enabledDestinations(settings).some((d) => d.id !== destinationId);
  // The developer destination follows Feedback rather than adding to the
  // user's export: only its own host needs confirming.
  const confirmEvenIfKnown = othersEnabled && entry.kind !== 'framebriar';
  if (!hostConfirmed && (entry.confirmedHost !== validation.host || confirmEvenIfKnown)) needs.push('destination');
  // The dialog must have named Framebriar's host too, or it isn't confirmed (it may
  // have connected while the dialog was open).
  else if (followNeedsConfirm && !followConfirmed) needs.push('destination');
  const usesSecrets = entry.kind === 'azure' || Object.keys((config as { headers?: Record<string, string> }).headers ?? {}).length > 0;
  if (usesSecrets && (await getSecureStorageState()) === 'weak' && !settings.weakStorageAccepted && !ack.weakStorage) {
    needs.push('weak_storage');
  }
  if (needs.length) {
    return {
      ok: false, reason: 'needs_confirmation', needs, host: validation.host, hosts: [...new Set(hosts)],
      ...(followNeedsConfirm ? { followHost } : {}),
      status: await getStatus(),
    };
  }

  try {
    await recordExportOptIn(preconditions?.optIn);
    preconditions?.afterOptIn();
    preconditions?.settings.check();
  } catch (err) {
    if (preconditions) throw err;
    // telemetry-exempt: logged and shown to the user; nothing was turned on.
    appLog('telemetry:control', 'warn', 'Could not save the telemetry opt-in', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
    return fail('opt_in_not_saved', 'Couldn\'t save this choice, so telemetry stays off. Try again.');
  }

  let enabledGeneration: object | undefined;
  await updateTelemetrySettings((s) => withFramebriarFollowing({
    ...withDestination(
      // The dialog named Framebriar's host as well: that confirms it.
      followConfirmed ? withDestination(s, 'framebriar', (d) => ({ ...d, confirmedHost: followHost })) : s,
      destinationId,
      (d) => {
        // Retire the previous choice at the guarded Off-to-On updater, before
        // either persistence or runtime startup can yield to delayed bookkeeping.
        if (!d.enabled && d.kind !== 'framebriar') enabledGeneration = invalidateDestination(destinationId);
        return {
          ...d,
          // Framebriar's switch is derived (withFramebriarFollowing): On confirms
          // its host and lets it follow Feedback; it is never a sticky On.
          enabled: d.kind !== 'framebriar',
          confirmedHost: validation.host,
          ...(d.kind === 'framebriar' ? { framebriar: { userOff: false } } : {}),
        };
      },
    ),
    // Phase 1 files can hold an enabled entry from before consent was asked;
    // consenting now covers every host listed, so keep those as they are.
    consentVersion: Math.max(s.consentVersion, TELEMETRY_CONSENT_VERSION),
    weakStorageAccepted: s.weakStorageAccepted || ack.weakStorage === true,
  }), preconditions?.settings);
  // Authorization is fenced at commit; a later disconnection must not skip applying the choice.
  // Before the runtime starts: anything buffered while it starts goes out live, so it isn't history (#2920).
  const turnedOnAt = Date.now();
  const ok = await applyRuntime();
  if (!ok || !getActiveDestinations().some((d) => d.id === destinationId)) {
    return fail('start_failed', getDestinationStartError(destinationId) ?? getLastStartError() ?? 'Telemetry failed to start.');
  }
  // The user turned it on here, from off: history recorded before now may be offered (#2920).
  if (enabledGeneration) noteDestinationEnabled(destinationId, entry.kind, turnedOnAt, enabledGeneration);
  return done();
}

export interface TelemetryResumePreconditions {
  optIn: SettingsCommitPrecondition;
  isPreconditionError: (err: unknown) => boolean;
  onCommitted?: () => void;
}

/**
 * Resume export paused on an unreadable flag file. Consent is on record, so
 * there's no dialog. Saving the flag as true is the opt-in the pause was waiting
 * for; if it can't be saved, or the file can't be kept first, export stays paused.
 */
export async function resumeExport(preconditions?: TelemetryResumePreconditions): Promise<TelemetryActionResult> {
  preconditions?.optIn.check();
  const { settings } = await prepare();
  if (settings.exportSuspended === undefined) return done();
  preconditions?.optIn.check();
  try {
    await (preconditions ? recordExportOptIn(preconditions.optIn) : recordExportOptIn());
  } catch (err) {
    if (preconditions?.isPreconditionError(err)) throw err;
    // telemetry-exempt: logged and shown to the user; export stays paused. The code only: never the file's contents.
    appLog('telemetry:control', 'warn', 'Could not save the telemetry opt-in', {
      meta: { code: (err as NodeJS.ErrnoException)?.code ?? 'unknown' },
    });
    return fail('opt_in_not_saved', 'Couldn\'t save this choice, so telemetry stays paused. Try again.');
  }
  preconditions?.onCommitted?.();
  // The flag now reads true, so if this save fails the next load clears the pause anyway.
  await updateTelemetrySettings((s) => {
    const next = { ...s };
    delete next.exportSuspended;
    return next;
  }).catch((err) => {
    // telemetry-exempt: logged; the saved flag resolves it on the next load.
    appLog('telemetry:control', 'warn', 'Could not save that telemetry export resumed', {
      meta: { code: (err as NodeJS.ErrnoException)?.code ?? 'unknown' },
    });
  });
  await applyRuntime();
  return done();
}

const NOT_CONFIGURED: Record<TelemetryDestinationEntry['kind'], string> = {
  azure: 'Save a connection string first.',
  otlp: 'Save an OTLP endpoint first.',
  framebriar: 'Connect Feedback in Settings, Feedback first.',
};

// --- Framebriar follows Feedback (spec §6.11) ------------------------------------

function currentFramebriarHost(): string | undefined {
  return getFramebriarTelemetrySource()?.()?.host;
}

/** Framebriar's host when it would follow export on (Feedback connected, not switched off by the user). */
function framebriarFollowHost(settings: TelemetrySettings): string | undefined {
  const entry = findDestination(settings, 'framebriar');
  if (!entry || entry.enabled || entry.framebriar?.userOff) return undefined;
  return currentFramebriarHost();
}

/**
 * Whether the developer destination should be exporting (spec §6.11): while
 * Feedback is connected, consent is recorded, its
 * current host is the one the user confirmed, and the user hasn't switched it
 * off. It doesn't need another destination on (#2097).
 */
function framebriarWanted(settings: TelemetrySettings): boolean {
  const entry = findDestination(settings, 'framebriar');
  const host = currentFramebriarHost();
  return !!entry && host !== undefined && exportPermitted(settings) && !entry.framebriar?.userOff && entry.confirmedHost === host;
}

/** The settings with Framebriar's switch matching framebriarWanted. Every path that changes another destination goes through this. */
function withFramebriarFollowing(settings: TelemetrySettings): TelemetrySettings {
  const entry = findDestination(settings, 'framebriar');
  if (!entry) return settings;
  // While paused the user's settings stay as they are, this derived one too.
  if (settings.exportSuspended !== undefined) return withoutIdleSuspension(settings);
  const want = framebriarWanted(settings);
  return entry.enabled === want ? settings : withDestination(settings, 'framebriar', (d) => ({ ...d, enabled: want }));
}

function enabledIds(settings: TelemetrySettings): string {
  return enabledDestinations(settings).map((d) => d.id).join(',');
}

let syncing: Promise<void> = Promise.resolve();

/**
 * Re-check Framebriar when Feedback's connection changes: turn it on or off to
 * match framebriarWanted, and restart the exporter when it should run but isn't
 * (Feedback connected after telemetry started) or is bound to a Feedback session
 * that has ended (Feedback restarted). Whenever Feedback isn't
 * connected the destination leaves the runtime, whatever its flags say.
 */
export function syncFramebriarDestination(): Promise<void> {
  syncing = syncing.then(async () => {
    const settings = getTelemetrySettings();
    const entry = findDestination(settings, 'framebriar');
    // State names only, never the host or a token (#2523).
    appLog('telemetry:control', 'info', 'Developer destination checked after a Feedback change', {
      meta: { wanted: framebriarWanted(settings), state: developerDestinationBlocker(settings) ?? 'wanted', enabled: entry?.enabled ?? false },
    });
    if (!entry) return;
    if (withFramebriarFollowing(settings) !== settings) {
      await updateTelemetrySettings(withFramebriarFollowing);
      await applyRuntime();
      return;
    }
    const active = getActiveDestinations().some((d) => d.id === 'framebriar');
    const current = getFramebriarTelemetrySource()?.();
    if (entry.enabled && current && (!active || getBoundFramebriarSession() !== current.sessionId)) await applyRuntime();
    else if (!entry.enabled && active) await applyRuntime();
  }).catch((err) => {
    // telemetry-exempt: logged; the next Feedback change retries.
    appLog('telemetry:control', 'warn', 'Could not update the Clubhouse developer destination', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
  });
  return syncing;
}

onFramebriarConnectionChanged(() => { void syncFramebriarDestination(); });

/** A destination's level and preset. */
export async function setFilter(
  destinationId: string,
  level: TelemetryLevel,
  preset: TelemetryFilterPreset,
  precondition?: SettingsCommitPrecondition,
): Promise<TelemetryActionResult> {
  if (!TELEMETRY_LEVELS.includes(level)) return fail('invalid_level', 'Unknown telemetry level.');
  if (!TELEMETRY_FILTER_PRESETS.includes(preset)) return fail('invalid_preset', 'Unknown filter preset.');
  precondition?.check();
  const { settings } = await prepare();
  if (!findDestination(settings, destinationId)) return fail('unknown_destination', 'Unknown destination.');
  precondition?.check();
  const apply = (s: TelemetrySettings) => withDestination(s, destinationId, (d) => ({ ...d, level, preset }));
  await (precondition ? updateTelemetrySettings(apply, precondition) : updateTelemetrySettings(apply));
  if (isRunning()) await restartTelemetry();
  return done();
}

export interface AdvancedInput {
  sampleRate?: number;
  otlpTemporality?: OtlpTemporality;
}

export async function setAdvanced(
  input: AdvancedInput,
  precondition?: SettingsCommitPrecondition,
): Promise<TelemetryActionResult> {
  precondition?.check();
  await prepare();
  if (input.sampleRate !== undefined && !(input.sampleRate > 0 && input.sampleRate <= 1)) {
    return fail('invalid_sample_rate', 'The sample rate must be greater than 0 and at most 1.');
  }
  if (input.otlpTemporality !== undefined && input.otlpTemporality !== 'cumulative' && input.otlpTemporality !== 'delta') {
    return fail('invalid_temporality', 'Unknown metric temporality.');
  }
  precondition?.check();
  const apply = (s: TelemetrySettings) => {
    let next = { ...s, ...(input.sampleRate !== undefined ? { sampleRate: input.sampleRate } : {}) };
    const temporality = input.otlpTemporality;
    if (temporality !== undefined) {
      next = withDestination(next, 'otlp', (d) => ({
        ...d,
        otlp: { endpoint: d.otlp?.endpoint ?? '', headerNames: d.otlp?.headerNames ?? [], temporality },
      }));
    }
    return next;
  };
  await (precondition ? updateTelemetrySettings(apply, precondition) : updateTelemetrySettings(apply));
  if (isRunning()) await restartTelemetry();
  return done();
}

/** Rotates the install id and hash salt together (spec §5.2). */
export async function resetInstallId(precondition?: SettingsCommitPrecondition): Promise<TelemetryActionResult> {
  precondition?.check();
  await prepare();
  precondition?.check();
  const rotate = (s: TelemetrySettings) => ({ ...s, ...createIdentity(), hashSaltSince: Date.now() });
  await (precondition ? updateTelemetrySettings(rotate, precondition) : updateTelemetrySettings(rotate));
  // A reset salt must not come back from the local record's (#2920), and local recording moves to the new one.
  deleteLocalSalt();
  if (isRunning()) await restartTelemetry({ clearOffline: true });
  await restartLocalRecording();
  return done();
}

export async function clearOfflineQueue(precondition?: () => void): Promise<TelemetryActionResult> {
  precondition?.();
  await deleteOfflineData().catch(() => {});
  return done();
}

/** Turns every destination off and removes the install id, salt and offline queue. */
export async function deleteLocalData(precondition?: SettingsCommitPrecondition): Promise<TelemetryActionResult> {
  precondition?.check();
  const { settings } = await prepare();
  precondition?.check();
  // Off for good: the developer destination is derived, so it's also marked
  // switched off, or Feedback reconnecting would turn it back on (#2097).
  const disableAll = (s: TelemetrySettings) => withoutIdleSuspension({
    ...s,
    destinations: s.destinations.map((d) => ({ ...d, enabled: false, ...(d.kind === 'framebriar' ? { framebriar: { userOff: true } } : {}) })),
  });
  await (precondition ? updateTelemetrySettings(disableAll, precondition) : updateTelemetrySettings(disableAll));
  // Also removes the local record's salt before the recorder restarts (#2920), so a destination added later starts from a fresh one.
  await disableTelemetry({ deleteLocalData: true });
  for (const d of settings.destinations) await noteTurnedOff(settings, d.id);
  return done();
}

/** Send a test span and event to one destination only, and report its results. */
export async function sendTest(destinationId: string, precondition?: () => void): Promise<TelemetryTestReport> {
  const { settings } = await prepare();
  const entry = findDestination(settings, destinationId);
  if (!entry) return { ok: false, message: 'Unknown destination.' };
  if (!isRunning() || !getActiveDestinations().some((d) => d.id === destinationId)) {
    return { ok: false, message: 'Turn this destination on to send a test event.' };
  }
  precondition?.();
  const result = await sendTestEvent(destinationId);
  const failed = result.exports?.find((r) => !r.ok);
  if (failed) {
    return { ok: false, latencyMs: result.latencyMs, httpStatus: failed.httpStatus, message: describeTestFailure(failed, entry.kind) };
  }
  if (!result.exports?.length) return { ok: false, latencyMs: result.latencyMs, message: 'No response from the destination within 10 seconds.' };
  return { ok: true, latencyMs: result.latencyMs, message: 'Accepted' };
}

export function getPreview(): TelemetryPreviewItem[] {
  return getRuntime()?.preview() ?? [];
}
