/** Dispatcher projection of the existing telemetry controls. Credentials never leave this module. */
import { createHash } from 'node:crypto';
import type { TelemetryLevel } from '../../shared/telemetry/attributes';
import type { OtlpHeaderInput, TelemetryStatus } from '../../shared/telemetry/settings-types';
import type { SettingsCommitPrecondition } from './settings-store';
import { findDestination, getTelemetrySettings, legacySecrets, validateDestination } from '../telemetry/settings';
import { readSecrets } from '../telemetry/secret-store';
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
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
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
export async function readTelemetryExport() {
  try { return projectExportStatus(await (await import('../telemetry/control')).getStatus()); }
  catch { throw new TelemetryExportError(); } // telemetry-exempt: fixed error only; underlying errors can carry credentials
}

async function snapshot() {
  const control = await import('../telemetry/control');
  const status = await control.getStatus(); // Existing readiness, migration and storage path.
  const settings = getTelemetrySettings();
  const secrets = { ...legacySecrets(settings), ...await readSecrets() };
  return { control, status, settings, secrets };
}
export async function prepareTelemetryExport(change: ExportChange) {
  try {
    const current = await snapshot();
    const entry = findDestination(current.settings, change.destination);
    if (!entry) return invalid();
    let host = exportHost(current.status.destinations.find(d => d.kind === change.destination)?.host);
    const previousHost = host;
    let otlp: { endpoint: string; headers: OtlpHeaderInput[] } | undefined;
    if (change.destination === 'otlp' && (change.endpoint !== undefined || change.headers !== undefined)) {
      otlp = { endpoint: change.endpoint ?? entry.otlp?.endpoint ?? '', headers: change.headers ?? (entry.otlp?.headerNames ?? []).map(name => ({ name })) };
      const headers: Record<string, string> = Object.create(null);
      const names = new Set<string>();
      for (const header of otlp.headers) {
        const name = header.name.trim();
        if (names.has(name.toLowerCase())) return invalid();
        names.add(name.toLowerCase());
        const value = header.value ?? current.secrets.otlpHeaders?.[name];
        if (typeof value !== 'string') return invalid();
        headers[name] = value;
      }
      const validation = validateDestination({ kind: 'otlp', endpoint: otlp.endpoint, headers });
      if (!validation.ok) return invalid();
      host = exportHost(validation.host);
    }
    if (change.connection_string !== undefined) {
      const validation = validateDestination({ kind: 'azure', connectionString: change.connection_string });
      if (!validation.ok) return invalid();
      host = exportHost(validation.host);
    }
    if ((change.enabled === true || change.test_connection === true || otlp || change.connection_string !== undefined) && !host) return invalid();
    const usesSecrets = change.destination === 'azure' || (otlp?.headers.length ?? entry.otlp?.headerNames.length ?? 0) > 0;
    if (usesSecrets && current.status.secureStorage === 'unavailable' && (otlp || change.connection_string !== undefined || change.enabled === true)) return invalid();
    const follow = current.status.destinations.find(d => d.kind === 'framebriar');
    const followHost = follow?.configured && !follow.userOff ? exportHost(follow.host) : null;
    const hosts = [...new Set([
      ...(host ? [host] : []),
      ...current.status.destinations.filter(d => current.settings.destinations.some(entry => entry.id === d.id && entry.enabled) && d.kind !== change.destination).map(d => exportHost(d.host)).filter((h): h is string => !!h),
      ...(change.enabled === true && followHost ? [followHost] : []),
    ])].sort();
    const weak = usesSecrets && current.status.secureStorage === 'weak' && !current.status.weakStorageAccepted;
    const preview = {
      destination: change.destination, endpoint_host: host, recipient_hosts: hosts,
      ...(change.enabled !== undefined ? { enabled: change.enabled } : {}),
      ...(change.detail_level !== undefined ? { detail_level: change.detail_level } : {}),
      connection_string: change.connection_string === undefined ? 'not changed' : 'set',
      headers: change.headers === undefined ? 'not changed' : change.headers.length ? 'set' : 'not set',
      test_connection: change.test_connection === true,
      consent: change.enabled === true && !current.status.consentAccepted,
      weak_storage: weak,
    };
    // Hash only. No secret or raw status is retained in an approval request.
    const state = hash([current.settings, current.secrets, current.status.secureStorage, followHost]);
    return { change, otlp, host, previousHost, followHost, preview, state };
  } catch { throw new TelemetryExportError(); } // telemetry-exempt: fixed error; never the source message
}
export type ExportPlan = Awaited<ReturnType<typeof prepareTelemetryExport>>;

/** Only invoked after the tool consumes a real person's exact-call approval. */
export async function applyTelemetryExport(plan: ExportPlan, assertAuthorized: () => void) {
  const completed: string[] = [];
  try {
    assertAuthorized();
    if ((await prepareTelemetryExport(plan.change)).state !== plan.state) return invalid();
    const { control } = await snapshot();
    const check = () => {
      assertAuthorized();
      // New recipients after preview must never be covered by an old consent.
      const settings = getTelemetrySettings();
      for (const d of settings.destinations) {
        if (!d.enabled) continue;
        const candidate = d.kind === 'otlp' ? exportHost(new URL(d.otlp?.endpoint ?? '').host)
          : d.kind === 'framebriar' ? exportHost(currentFramebriarExport()?.host) : null;
        // An approved replacement passes through its original host before
        // the save and its new host afterward, including when followed by Off.
        if (d.id === plan.change.destination && d.kind === 'otlp' && plan.otlp) {
          if (candidate !== plan.previousHost && candidate !== plan.host) invalid();
          continue;
        }
        if (candidate && !plan.preview.recipient_hosts.includes(candidate)) invalid();
      }
      if (plan.change.enabled === true && !findDestination(settings, 'framebriar')?.framebriar?.userOff) {
        const follow = exportHost(currentFramebriarExport()?.host);
        if (follow !== plan.followHost) invalid();
      }
    };
    const precondition: SettingsCommitPrecondition = { prepare: async () => {}, check, atomicCommitted: () => { completed.push('settings'); } };
    const secretPreconditions = { settings: precondition, secret: { check, committed: () => { completed.push('credentials'); } } };
    const ack = { host: plan.host ?? undefined, followHost: plan.followHost ?? undefined, consent: plan.preview.consent, weakStorage: plan.preview.weak_storage };
    const accept = (result: { ok: boolean }) => { if (!result.ok) invalid(); };
    if (plan.change.connection_string !== undefined) {
      check(); accept(await control.saveAzureConnectionString(plan.change.connection_string, ack, secretPreconditions)); completed.push('connection_string');
    }
    if (plan.otlp) { check(); accept(await control.saveOtlpConfig(plan.otlp, ack, secretPreconditions)); completed.push('otlp'); }
    if (plan.change.detail_level !== undefined) {
      check(); const entry = findDestination(getTelemetrySettings(), plan.change.destination)!;
      accept(await control.setFilter(plan.change.destination, plan.change.detail_level, entry.preset, precondition)); completed.push('detail_level');
    }
    if (plan.change.enabled !== undefined) {
      check(); accept(await control.setEnabled(plan.change.destination, plan.change.enabled, ack, { settings: precondition, optIn: precondition, afterOptIn: check })); completed.push('enabled');
    }
    let test;
    if (plan.change.test_connection === true) {
      check(); const report = await control.sendTest(plan.change.destination, check);
      test = { ok: report.ok === true, ...(number(report.latencyMs) !== undefined ? { latency_ms: report.latencyMs } : {}),
        ...(number(report.httpStatus) !== undefined ? { http_status: report.httpStatus } : {}), outcome: report.ok ? 'accepted' : 'not_accepted' };
    }
    return { ok: true, completed, ...(test ? { test } : {}), settings: await readTelemetryExport() };
  } catch {
    // telemetry-exempt: partial commits are reported explicitly without the source exception
    return { ok: false, completed, outcome: completed.length ? 'partially_applied' : 'not_applied', message: new TelemetryExportError().message };
  }
}
