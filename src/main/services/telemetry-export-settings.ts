/** Dispatcher projection of the existing telemetry controls. Credentials never leave this module. */
import type { TelemetryLevel } from '../../shared/telemetry/attributes';
import type { OtlpHeaderInput, TelemetryStatus } from '../../shared/telemetry/settings-types';
import type { SettingsCommitPrecondition } from './settings-store';
import { findDestination, readTelemetrySettingsSnapshot, updateTelemetrySettings, legacySecrets, resolveDestination, validateDestination, withDestination, migrateLegacySecrets } from '../telemetry/settings';
import { readSecrets, getSecureStorageState } from '../telemetry/secret-store';
import { peekStoredFlag } from './experimental-settings';
import { app } from 'electron';
import { TELEMETRY_CONSENT_VERSION } from '../../shared/telemetry/settings-types';
import { assertTelemetryMutation, telemetryLogicalCommit, telemetryRevisionFingerprint, telemetryTargetFingerprint, withBoundTelemetryOperation, withTelemetryMutation, type BoundTelemetryOperation, type TelemetryMutationToken } from '../telemetry/mutation-lock';
import { currentFramebriarExport } from '../telemetry/destinations/framebriar-source';

export type ExportKind = 'azure' | 'otlp';
export interface ExportChange {
  destination: ExportKind;
  enabled?: boolean;
  detail_level?: TelemetryLevel;
  connection_string?: string;
  endpoint?: string;
  headers?: OtlpHeaderInput[];
  test_connection?: boolean;
}
/** All failures are fixed codes. Never wrap an underlying error or retain its cause. */
export class TelemetryExportError extends Error {
  constructor() { super('Telemetry export settings could not be read or changed. Read the current state before trying again.'); }
}
const invalid = (): never => { throw new TelemetryExportError(); };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
/** Even malformed persisted host fields cannot turn a host-only result into a URL. */
export function exportHost(value: unknown): string | null {
  if (typeof value !== 'string' || !value || /[\s/@?#\\]/.test(value)) return null;
  try { const u = new URL(`https://${value}`); return u.host === value ? u.host : null; } catch { return null; }
}
export function validateExportChange(args: Record<string, unknown>): ExportChange {
  const fields = ['destination', 'enabled', 'detail_level', 'connection_string', 'endpoint', 'headers', 'test_connection'];
  if (Object.keys(args).some(k => !fields.includes(k)) || !['azure', 'otlp'].includes(args.destination as string)
    || !Object.keys(args).some(k => k !== 'destination')) invalid();
  for (const key of ['enabled', 'test_connection']) if (args[key] !== undefined && typeof args[key] !== 'boolean') invalid();
  if (args.detail_level !== undefined && !['errors', 'standard', 'detailed'].includes(args.detail_level as string)) invalid();
  if (args.connection_string !== undefined && (args.destination !== 'azure' || typeof args.connection_string !== 'string' || args.connection_string.length > 4096 || !args.connection_string.trim())) invalid();
  if (args.endpoint !== undefined && (args.destination !== 'otlp' || typeof args.endpoint !== 'string' || args.endpoint.length > 2048 || !args.endpoint.trim())) invalid();
  if (args.headers !== undefined) {
    if (args.destination !== 'otlp' || !Array.isArray(args.headers) || args.headers.length > 20) invalid();
    for (const header of args.headers as unknown[]) {
      if (!object(header) || Object.keys(header).some(k => !['name', 'value'].includes(k)) || typeof header.name !== 'string' || header.name.length > 128
        || (header.value !== undefined && (typeof header.value !== 'string' || header.value.length > 8192))) invalid();
    }
  }
  if (args.connection_string !== undefined && !validateDestination({ kind: 'azure', connectionString: args.connection_string as string }).ok) invalid();
  // Copy validated fields: callers cannot change arguments while the write is queued.
  return structuredClone(args) as unknown as ExportChange;
}

/** A fresh object with no masked suffixes, header names, URLs or free-form failure text. */
export function projectExportStatus(status: TelemetryStatus) {
  return {
    schema_version: 1 as const, running: status.running === true, export_paused: status.exportPaused === true,
    destinations: (['azure', 'otlp'] as const).map(kind => {
      const d = status.destinations.find(entry => entry.kind === kind);
      const state = d?.health.state;
      return {
        kind, label: kind === 'azure' ? 'Application Insights' : 'OTLP', endpoint_host: exportHost(d?.host),
        configured: d?.configured === true, enabled: d?.enabled === true,
        detail_level: d && ['errors', 'standard', 'detailed'].includes(d.level) ? d.level : 'standard',
        connection_string: kind === 'azure' && status.azure.configured ? 'set' : 'not set',
        headers: kind === 'otlp' && status.otlp.headers.length > 0 ? 'set' : 'not set',
        health: {
          state: state && ['off', 'pending', 'ok', 'failing', 'error'].includes(state) ? state : 'off',
          ...(number(d?.health.lastSuccessAt) !== undefined ? { last_success_at: d!.health.lastSuccessAt } : {}),
          ...(number(d?.health.lastFailureAt) !== undefined ? { last_failure_at: d!.health.lastFailureAt } : {}),
        },
      };
    }),
  };
}
export async function readTelemetryExport(token?: TelemetryMutationToken) {
  try {
    if (!token) await ready();
    return await withTelemetryMutation('snapshot', async own => {
      const captured = await snapshot(own);
      const runtime = await import('../telemetry/bootstrap');
      const { getRuntime } = await import('../telemetry/facade');
      const health = getRuntime()?.destinationHealth() ?? {};
      const active = new Set(runtime.getActiveDestinations().map(d => d.id));
      return {
        schema_version: 1 as const, running: runtime.isRunning(), export_paused: captured.settings.exportSuspended !== undefined,
        destinations: (['azure', 'otlp'] as const).map(kind => {
          const entry = findDestination(captured.settings, kind);
          const target = targetOf(resolveDestination(entry, captured.settings, captured.secrets));
          const enabled = !!entry?.enabled && captured.settings.consentVersion >= TELEMETRY_CONSENT_VERSION;
          const record = health[kind];
          const current = runtime.currentExportTargetMatches(kind, captured.settings, captured.secrets);
          const state = !enabled || captured.settings.exportSuspended !== undefined ? 'off'
            : active.has(kind) ? !current ? 'pending' : record?.lastFailure ? 'failing' : record?.lastSuccessAt ? 'ok' : 'pending'
            : runtime.getDestinationStartError(kind) ? 'error' : 'pending';
          return { kind, label: kind === 'azure' ? 'Application Insights' : 'OTLP', endpoint_host: target?.endpoint_host ?? null,
            configured: !!target, enabled, detail_level: entry && ['errors', 'standard', 'detailed'].includes(entry.level) ? entry.level : 'standard',
            connection_string: kind === 'azure' && captured.secrets.connectionString ? 'set' : 'not set',
            headers: kind === 'otlp' && entry?.otlp?.headerNames.some(name => typeof captured.secrets.otlpHeaders?.[name] === 'string') ? 'set' : 'not set',
            health: { state, ...(current && number(record?.lastSuccessAt) !== undefined ? { last_success_at: record!.lastSuccessAt } : {}),
              ...(current && number(record?.lastFailureAt) !== undefined ? { last_failure_at: record!.lastFailureAt } : {}) },
          };
        }),
      };
    }, token);
  } catch { throw new TelemetryExportError(); } // telemetry-exempt: fixed error only; source failures can carry credentials
}

function immutable<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) immutable(child);
    Object.freeze(value);
  }
  return value;
}
function targetOf(config: ReturnType<typeof resolveDestination>) {
  const validation = validateDestination(config);
  if (!validation.ok || !config) return null;
  const url = validation.url;
  return { kind: config.kind, scheme: url.protocol.slice(0, -1), host: url.hostname,
    port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)), endpoint_host: url.host };
}
function followIdentity() {
  const source = currentFramebriarExport();
  if (!source) return { followHost: null, followSession: null, followTarget: null, followUrls: [] as string[] };
  const urls = (['traces', 'metrics', 'logs'] as const).map(signal => new URL(source.options(signal).url));
  if (urls.some(url => url.protocol !== 'https:' || url.host !== urls[0].host || url.username || url.password)
    || exportHost(source.host) !== urls[0].host) return invalid();
  const url = urls[0];
  return { followHost: url.host, followSession: source.sessionId,
    followTarget: { kind: 'framebriar', scheme: 'https', host: url.hostname, port: Number(url.port || 443), endpoint_host: url.host },
    followUrls: urls.map(value => value.href) };
}
async function snapshot(token: TelemetryMutationToken) {
  assertTelemetryMutation(token);
  const settings = structuredClone(readTelemetrySettingsSnapshot());
  const secrets = structuredClone({ ...legacySecrets(settings), ...await readSecrets() });
  const storage = await getSecureStorageState();
  const optIn = peekStoredFlag('telemetry');
  const follow = followIdentity();
  assertTelemetryMutation(token);
  return immutable({ settings, secrets, storage, optIn, ...follow });
}
async function ready() {
  await app.whenReady();
  await migrateLegacySecrets();
}
export async function prepareTelemetryExport(input: ExportChange) {
  try {
    await ready();
    const change = immutable(validateExportChange(input as unknown as Record<string, unknown>));
    return await withTelemetryMutation('snapshot', async token => {
      const current = await snapshot(token);
      const entry = findDestination(current.settings, change.destination);
      if (!entry) return invalid();
      const previous = targetOf(resolveDestination(entry, current.settings, current.secrets));
      let settings = structuredClone(current.settings);
      const secrets = structuredClone(current.secrets);
      let otlp: { endpoint: string; headers: OtlpHeaderInput[] } | undefined;
      if (change.connection_string !== undefined) secrets.connectionString = change.connection_string.trim();
      if (change.destination === 'otlp' && (change.endpoint !== undefined || change.headers !== undefined)) {
        const headers: OtlpHeaderInput[] = change.headers ?? (entry.otlp?.headerNames ?? []).map(name => ({ name }));
        const values: Record<string, string> = Object.create(null);
        const names = new Set<string>();
        for (const header of headers) {
          const name = header.name.trim();
          if (names.has(name.toLowerCase())) return invalid();
          names.add(name.toLowerCase());
          const value = header.value ?? current.secrets.otlpHeaders?.[name];
          if (typeof value !== 'string') return invalid();
          values[name] = value;
        }
        otlp = { endpoint: (change.endpoint ?? entry.otlp?.endpoint ?? '').trim(), headers: Object.entries(values).map(([name, value]) => ({ name, value })) };
        secrets.otlpHeaders = Object.keys(values).length ? values : undefined;
        settings = withDestination(settings, 'otlp', d => ({ ...d, otlp: { endpoint: otlp!.endpoint, headerNames: Object.keys(values), temporality: d.otlp?.temporality ?? 'cumulative' } }));
      }
      const desiredEntry = findDestination(settings, change.destination)!;
      const target = targetOf(resolveDestination(desiredEntry, settings, secrets));
      // Every selected backend has a resolved identity, including Azure. No status-message host is trusted.
      if (!target) return invalid();
      const host = target.endpoint_host;
      const usesSecrets = change.destination === 'azure' || (desiredEntry.otlp?.headerNames.length ?? 0) > 0;
      if (usesSecrets && current.storage === 'unavailable' && (otlp || change.connection_string !== undefined || change.enabled === true)) return invalid();
      const weak = usesSecrets && current.storage === 'weak' && !settings.weakStorageAccepted;
      const consent = change.enabled === true && settings.consentVersion < TELEMETRY_CONSENT_VERSION;
      settings = withDestination(settings, change.destination, d => ({ ...d,
        ...(change.detail_level !== undefined ? { level: change.detail_level } : {}),
        ...(change.enabled !== undefined ? { enabled: change.enabled } : {}),
        ...((otlp || change.enabled === true || (change.connection_string !== undefined && entry.enabled)) ? { confirmedHost: host } : {}),
      }));
      if (change.enabled === true) settings = { ...settings, consentVersion: Math.max(settings.consentVersion, TELEMETRY_CONSENT_VERSION) };
      if (weak) settings = { ...settings, weakStorageAccepted: true };
      const follow = findDestination(settings, 'framebriar');
      const followHost = follow && !follow.framebriar?.userOff ? current.followHost : null;
      if (followHost && change.enabled === true) settings = withDestination(settings, 'framebriar', d => ({ ...d, confirmedHost: followHost }));
      if (follow) settings = withDestination(settings, 'framebriar', d => ({ ...d, enabled: !!followHost && settings.exportSuspended === undefined && settings.consentVersion >= TELEMETRY_CONSENT_VERSION && d.confirmedHost === followHost }));
      const targets = settings.destinations.filter(d => d.enabled && d.kind !== 'framebriar').map(d => targetOf(resolveDestination(d, settings, secrets)));
      if (targets.some(t => t === null)) return invalid();
      const hosts = [...new Set([host, ...targets.map(t => t!.endpoint_host), ...(followHost && (change.enabled === true || follow?.enabled) ? [followHost] : [])])].sort();
      const preview = {
        destination: change.destination, endpoint_host: host, previous_endpoint_host: previous?.endpoint_host ?? null,
        recipient_hosts: hosts, recipient_targets: [target, ...targets.filter(t => t!.kind !== change.destination), ...(followHost && hosts.includes(followHost) && current.followTarget ? [current.followTarget] : [])],
        ...(change.enabled !== undefined ? { enabled: change.enabled } : {}),
        ...(change.detail_level !== undefined ? { detail_level: change.detail_level } : {}),
        connection_string: change.connection_string === undefined ? 'not changed' : 'set',
        headers: change.headers === undefined ? 'not changed' : change.headers.length ? 'set' : 'not set',
        test_connection: change.test_connection === true, consent, weak_storage: weak,
      };
      return immutable({ change, otlp, host, previousHost: previous?.endpoint_host ?? null, followHost, preview,
        before: current, settings, secrets, target, state: telemetryRevisionFingerprint(current) });
    });
  } catch { throw new TelemetryExportError(); } // telemetry-exempt: fixed errors only
}
export type ExportPlan = Awaited<ReturnType<typeof prepareTelemetryExport>>;

async function applyTelemetryExportMutation(
  plan: ExportPlan,
  assertAuthorized: () => void,
  completed: string[],
  disabledBookkeeping: Array<() => Promise<void>>,
) {
  try {
    assertAuthorized();
    const control = await import('../telemetry/control');
    return await withTelemetryMutation('dispatcher', async token => {
      if (telemetryRevisionFingerprint(await snapshot(token)) !== plan.state) return invalid();
      const check = () => {
        assertTelemetryMutation(token); assertAuthorized();
        // The replacement may pass through A then B while this holder saves it.
        // Other supported writers cannot change settings, secrets or opt-in until release.
        if (telemetryTargetFingerprint(followIdentity()) !== telemetryTargetFingerprint({ followHost: plan.before.followHost,
          followSession: plan.before.followSession, followTarget: plan.before.followTarget, followUrls: plan.before.followUrls })) invalid();
      };
      const wasEnabled = findDestination(plan.before.settings, plan.change.destination)!.enabled
        && plan.before.settings.consentVersion >= TELEMETRY_CONSENT_VERSION && plan.before.settings.exportSuspended === undefined;
      const replacing = wasEnabled && (plan.change.connection_string !== undefined || !!plan.otlp || plan.change.detail_level !== undefined);
      // Persist Off before changing a live destination's configuration. A partial
      // multi-file save can therefore never auto-start an old URL with new credentials.
      const preparationSettings = replacing ? immutable(withDestination(plan.settings, plan.change.destination, d => ({ ...d, enabled: false }))) : plan.settings;
      const bound: BoundTelemetryOperation = { token, settings: preparationSettings, secrets: plan.secrets, check, finished: false, accepted: false };
      return withBoundTelemetryOperation(bound, async () => {
        const precondition: SettingsCommitPrecondition = { telemetryMutation: token, prepare: async () => {}, check,
          logicalCommit: commit => telemetryLogicalCommit(token, check, commit), atomicCommitted: () => { completed.push('settings'); } };
        const secretPreconditions = { settings: precondition, secret: { telemetryMutation: token, check,
          logicalCommit: (commit: () => void) => telemetryLogicalCommit(token, check, commit), committed: () => { completed.push('credentials'); } } };
        const ack = { host: plan.host, followHost: plan.followHost ?? undefined, consent: plan.preview.consent, weakStorage: plan.preview.weak_storage };
        const accept = (result: { ok: boolean }) => { if (!result.ok) invalid(); };
        check();
        if (replacing) {
          await updateTelemetrySettings(s => withDestination(s, plan.change.destination, d => ({ ...d, enabled: false })), precondition);
          // An internal reconfiguration pause is not a user Off/On or a history offer.
          const runtime = await import('../telemetry/bootstrap');
          // Preserve the existing identity path: a first startup happens only
          // after configuration is durable, never during an idle preparation.
          if (runtime.isRunning()) await runtime.restartTelemetry({ clearOffline: plan.change.connection_string !== undefined });
          completed.push('paused_for_change');
          // Any remaining runtime has only the unchanged, approved recipients.
          bound.accepted = true;
        }
        if (plan.change.connection_string !== undefined) { accept(await control.saveAzureConnectionString(plan.secrets.connectionString!, ack, secretPreconditions)); completed.push('connection_string'); }
        if (plan.otlp) { check(); accept(await control.saveOtlpConfig(plan.otlp, ack, secretPreconditions)); completed.push('otlp'); }
        if (plan.change.detail_level !== undefined) { check(); accept(await control.setFilter(plan.change.destination, plan.change.detail_level, findDestination(plan.settings, plan.change.destination)!.preset, precondition)); completed.push('detail_level'); }
        const finalBound: BoundTelemetryOperation = { token, settings: plan.settings, secrets: plan.secrets, check, finished: false, accepted: false };
        return withBoundTelemetryOperation(finalBound, async () => {
          if (replacing && findDestination(plan.settings, plan.change.destination)!.enabled) {
            check(); await updateTelemetrySettings(s => ({ ...withDestination(s, plan.change.destination, d => ({ ...d, enabled: true })),
              consentVersion: Math.max(s.consentVersion, plan.settings.consentVersion), weakStorageAccepted: s.weakStorageAccepted || plan.settings.weakStorageAccepted,
            }), precondition);
            if (!(await (await import('../telemetry/bootstrap')).restartTelemetry())) invalid();
            completed.push('enabled');
          } else if (plan.change.enabled !== undefined) { check(); accept(await control.setEnabled(plan.change.destination, plan.change.enabled, ack, {
            settings: precondition, optIn: precondition, afterOptIn: check,
            deferDisabledBookkeeping: finish => { disabledBookkeeping.push(finish); },
          })); completed.push('enabled'); }
          let test;
          if (plan.change.test_connection === true) {
            check(); const report = await control.sendTest(plan.change.destination, check); check();
            test = { ok: report.ok === true, destination: plan.change.destination, endpoint_host: plan.host,
              ...(number(report.latencyMs) !== undefined ? { latency_ms: report.latencyMs } : {}), ...(number(report.httpStatus) !== undefined ? { http_status: report.httpStatus } : {}), outcome: report.ok ? 'accepted' : 'not_accepted' };
          }
          const settings = await readTelemetryExport(token);
          check(); finalBound.accepted = true; bound.accepted = true;
          return { ok: true, completed, ...(test ? { test } : {}), settings };
        });
      });
    });
  } catch {
    // telemetry-exempt: report partial durable completion, never roll another writer back
    return { ok: false, completed, outcome: completed.length ? 'partially_applied' : 'not_applied', message: new TelemetryExportError().message };
  }
}

/** Preview waits own no lock. After approval, all supported writers serialize through completion. */
export async function applyTelemetryExport(plan: ExportPlan, assertAuthorized: () => void) {
  const completed: string[] = [];
  const disabledBookkeeping: Array<() => Promise<void>> = [];
  const result = await applyTelemetryExportMutation(plan, assertAuthorized, completed, disabledBookkeeping);
  // Both the mutation holder and the bound operation have ended here. These
  // captured, single-use tickets use the ordinary serialized writer; they must
  // also settle after an operation failure or revoked request.
  let bookkeepingFailed = false;
  for (const finish of disabledBookkeeping) {
    try { await finish(); }
    catch {
      // telemetry-exempt: the receipt reports this failure without disclosing the source error
      bookkeepingFailed = true;
    }
  }
  if (bookkeepingFailed) return { ...result, ok: false, completed,
    outcome: completed.length ? 'partially_applied' : 'not_applied',
    message: 'message' in result ? result.message : 'Telemetry export changed, but its history bookkeeping did not complete.',
    bookkeeping: 'not_completed' as const,
  };
  return result;
}
