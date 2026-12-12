import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TelemetryStatus } from '../../shared/telemetry/settings-types';
import type { TelemetrySettings } from '../telemetry/settings';

const h = vi.hoisted(() => ({ settings: {} as TelemetrySettings, secrets: {} as { connectionString?: string; otlpHeaders?: Record<string, string> },
  status: {} as TelemetryStatus, failRead: false, source: null as import('../telemetry/destinations/framebriar-source').FramebriarTelemetryExport | null, saveAzure: vi.fn(), saveOtlp: vi.fn(), filter: vi.fn(), enabled: vi.fn(), test: vi.fn(), get: vi.fn(), appLog: vi.fn(), rendererLog: vi.fn(), span: vi.fn() }));
vi.mock('../telemetry/settings', async original => ({ ...await original<typeof import('../telemetry/settings')>(), getTelemetrySettings: () => h.settings, readTelemetrySettingsSnapshot: () => h.settings,
  updateTelemetrySettings: async (fn: (s: TelemetrySettings) => TelemetrySettings, precondition?: { check: () => void }) => { precondition?.check(); h.settings = fn(h.settings); return h.settings; }, migrateLegacySecrets: async () => true }));
vi.mock('../telemetry/bootstrap', () => ({ restartTelemetry: async () => true, currentExportTargetMatches: () => true,
  isRunning: () => h.status.running, getActiveDestinations: () => h.status.destinations.filter(d => d.active).map(d => ({ id: d.id, kind: d.kind })), getDestinationStartError: () => undefined }));
vi.mock('../telemetry/secret-store', () => ({ readSecrets: async () => { if (h.failRead) throw new Error('synthetic-private-telemetry-sentinel'); return h.secrets; }, getSecretPath: () => '', getSecureStorageState: async () => h.status.secureStorage }));
vi.mock('../telemetry/destinations/framebriar-source', () => ({ currentFramebriarExport: () => h.source, getFramebriarTelemetrySource: () => () => h.source }));
vi.mock('../telemetry/control', () => ({ getStatus: h.get, saveAzureConnectionString: h.saveAzure, saveOtlpConfig: h.saveOtlp,
  setFilter: h.filter, setEnabled: h.enabled, sendTest: h.test }));
vi.mock('./log-service', () => ({ appLog: h.appLog, rendererLog: h.rendererLog }));
vi.mock('../telemetry/facade', () => ({ tel: { exception: h.span, event: h.span, startSpan: h.span }, getRuntime: () => null }));

import { applyTelemetryExport, exportHost, prepareTelemetryExport, projectExportStatus, readTelemetryExport, TelemetryExportError, validateExportChange } from './telemetry-export-settings';
import { TELEMETRY_SETTINGS } from '../../shared/settings-definitions';
import { TELEMETRY_CONSENT_VERSION } from '../../shared/telemetry/settings-types';
import { currentBoundTelemetryOperation, withTelemetryMutation } from '../telemetry/mutation-lock';

const SENTINEL = 'synthetic-private-telemetry-sentinel';
const CS = `InstrumentationKey=12345678-1234-1234-1234-123456789abc;IngestionEndpoint=https://westus.applicationinsights.azure.com/;Extra=${SENTINEL}`;
beforeEach(() => {
  vi.clearAllMocks();
  h.source = null;
  h.failRead = false;
  h.settings = structuredClone(TELEMETRY_SETTINGS.defaults);
  h.settings.consentVersion = TELEMETRY_CONSENT_VERSION;
  h.secrets = { connectionString: CS, otlpHeaders: { authorization: SENTINEL } };
  h.settings.destinations.find(d => d.kind === 'otlp')!.otlp = { endpoint: 'https://collector.example/private', headerNames: ['authorization'], temporality: 'cumulative' };
  h.status = {
    running: true, exportPaused: false, consentAccepted: true, secureStorage: 'available', weakStorageAccepted: false,
    azure: { configured: true, ikeyLast4: SENTINEL }, otlp: { configured: true, endpoint: `https://collector.example/${SENTINEL}`, headers: [{ name: SENTINEL, last4: SENTINEL }], temporality: 'cumulative' },
    destinations: ['azure', 'otlp'].map(kind => ({ id: kind, kind, enabled: false, configured: true, level: 'standard', preset: 'all', host: kind === 'azure' ? 'westus.applicationinsights.azure.com' : 'collector.example', health: { state: 'failing', message: SENTINEL, lastSuccessAt: 42 }, label: SENTINEL, active: false })),
  } as TelemetryStatus;
  h.get.mockImplementation(async () => h.status);
  for (const fn of [h.saveAzure, h.saveOtlp, h.filter, h.enabled]) fn.mockResolvedValue({ ok: true, status: h.status, message: SENTINEL });
  h.test.mockResolvedValue({ ok: false, httpStatus: 401, latencyMs: 12, message: SENTINEL });
});
const noEcho = (value: unknown) => {
  expect(JSON.stringify(value)).not.toContain(SENTINEL);
  for (const fn of [h.appLog, h.rendererLog, h.span]) expect(JSON.stringify(fn.mock.calls)).not.toContain(SENTINEL);
};

describe('write-only telemetry settings', () => {
  it.each(['success', 'failure', 'cancel'] as const)('drains every stopped ticket once after holder release on %s', async outcome => {
    const plan = await prepareTelemetryExport({ destination: 'azure', enabled: false });
    const calls: string[] = []; let allowed = true;
    const finishes = [0, 1].map(index => vi.fn(async () => {
      expect(currentBoundTelemetryOperation()).toBeUndefined();
      // A no-token writer would deadlock if the dispatcher still held the lock.
      await withTelemetryMutation('settings', async () => { calls.push(`finish:${index}`); });
    }));
    h.enabled.mockImplementation(async (_id, _on, _ack, preconditions) => {
      preconditions.settings.check();
      for (const finish of finishes) preconditions.deferDisabledBookkeeping(finish);
      calls.push('stopped');
      if (outcome === 'failure') throw new Error(SENTINEL);
      if (outcome === 'cancel') allowed = false;
      return { ok: true };
    });
    const result = await applyTelemetryExport(plan, () => { if (!allowed) throw new Error(SENTINEL); });
    expect(result.ok).toBe(outcome === 'success');
    expect(calls).toEqual(['stopped', 'finish:0', 'finish:1']);
    for (const finish of finishes) expect(finish).toHaveBeenCalledTimes(1);
    noEcho(result);
  });

  it.each([false, true])('reports bookkeeping failure without losing the primary failure=%s or dropping later tickets', async primaryFailure => {
    const plan = await prepareTelemetryExport({ destination: 'azure', enabled: false });
    const broken = vi.fn(async () => { throw new Error(SENTINEL); });
    const later = vi.fn(async () => { await withTelemetryMutation('settings', async () => {}); });
    h.enabled.mockImplementation(async (_id, _on, _ack, preconditions) => {
      preconditions.deferDisabledBookkeeping(broken); preconditions.deferDisabledBookkeeping(later);
      if (primaryFailure) throw new Error(SENTINEL);
      return { ok: true };
    });
    const result = await applyTelemetryExport(plan, () => {});
    expect(result).toMatchObject({ ok: false, bookkeeping: 'not_completed', outcome: primaryFailure ? 'not_applied' : 'partially_applied' });
    expect('message' in result ? result.message : undefined).toBe(primaryFailure ? new TelemetryExportError().message : 'Telemetry export changed, but its history bookkeeping did not complete.');
    expect(broken).toHaveBeenCalledTimes(1); expect(later).toHaveBeenCalledTimes(1);
    noEcho(result);
  });

  it('projects only hosts, closed health states and set/not-set credentials', async () => {
    const status = await readTelemetryExport();
    expect(status.destinations[0]).toMatchObject({ kind: 'azure', connection_string: 'set', endpoint_host: 'westus.applicationinsights.azure.com', health: { state: 'off' } });
    expect(status.destinations[1]).toMatchObject({ kind: 'otlp', headers: 'set', endpoint_host: 'collector.example' });
    noEcho(status);
    for (const value of ['https://collector.example/path', 'collector.example/private', `user:${SENTINEL}@collector.example`, `collector.example?${SENTINEL}`]) expect(exportHost(value)).toBeNull();
    h.status.destinations[1].host = `collector.example/${SENTINEL}`;
    noEcho(projectExportStatus(h.status));
  });
  it.each(['http://remote.example', 'http://127.0.0.2', 'ftp://localhost', `https://user:${SENTINEL}@collector.example`])('reuses existing endpoint validation: %s', async endpoint => {
    await expect(prepareTelemetryExport(validateExportChange({ destination: 'otlp', endpoint }))).rejects.toThrow(TelemetryExportError);
    expect(h.saveOtlp).not.toHaveBeenCalled();
  });
  it.each(['https://collector.example', 'http://localhost:4318', 'http://127.0.0.1:4318', 'http://[::1]:4318'])('accepts existing HTTPS/loopback contract: %s', async endpoint => {
    const plan = await prepareTelemetryExport(validateExportChange({ destination: 'otlp', endpoint }));
    expect(plan.preview.endpoint_host).toBe(new URL(endpoint).host);
    const url = new URL(endpoint);
    expect(plan.target).toMatchObject({ kind: 'otlp', scheme: url.protocol.slice(0, -1), host: url.hostname, port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)) });
    expect(plan.otlp?.headers).toEqual([{ name: 'authorization', value: SENTINEL }]);
    noEcho(plan.preview);
  });
  it.each([
    { destination: 'azure', endpoint: SENTINEL }, { destination: 'otlp', connection_string: SENTINEL },
    { destination: 'azure', connection_string: `InstrumentationKey=${SENTINEL}` }, { destination: 'azure', enabled: SENTINEL },
    { destination: 'otlp', headers: [{ name: 'authorization', value: SENTINEL, extra: SENTINEL }] },
    { destination: 'azure', detail_level: SENTINEL }, { destination: 'azure', [SENTINEL]: true }, { destination: 'otlp' },
  ])('rejects invalid fields without reflecting them', args => {
    try { validateExportChange(args); throw new Error('expected refusal'); } catch (error) { expect(error).toBeInstanceOf(TelemetryExportError); noEcho(String(error)); }
  });
  it.each([[{ name: `bad ${SENTINEL}`, value: SENTINEL }], [{ name: 'host', value: SENTINEL }], [{ name: 'a', value: SENTINEL }, { name: 'A', value: SENTINEL }], [{ name: 'missing' }]].map(headers => [headers]))('rejects malformed, reserved, duplicate or missing headers without echo', async headers => {
    const error = await prepareTelemetryExport(validateExportChange({ destination: 'otlp', headers })).catch(e => e);
    expect(error).toBeInstanceOf(TelemetryExportError); noEcho(String(error));
  });
  it('retains endpoint for headers-only changes and clears an explicitly empty header set', async () => {
    const plan = await prepareTelemetryExport(validateExportChange({ destination: 'otlp', headers: [] }));
    expect(plan.otlp).toEqual({ endpoint: 'https://collector.example/private', headers: [] });
  });
  it('names every recipient, initial consent and weak-storage warning before side effects', async () => {
    h.status.consentAccepted = false; h.status.secureStorage = 'weak';
    h.settings.consentVersion = 0;
    h.source = { host: 'feedback.example', sessionId: 'synthetic-session', options: () => ({ url: 'https://feedback.example', headers: async () => ({}) }) };
    h.settings.destinations.find(d => d.kind === 'framebriar')!.framebriar = { userOff: false };
    h.status.destinations[1].enabled = true;
    h.settings.destinations.find(d => d.kind === 'otlp')!.enabled = true;
    h.status.destinations.push({ kind: 'framebriar', host: 'feedback.example', configured: true, enabled: false } as TelemetryStatus['destinations'][number]);
    const plan = await prepareTelemetryExport(validateExportChange({ destination: 'azure', connection_string: CS, enabled: true }));
    expect(plan.preview).toMatchObject({ consent: true, weak_storage: true, recipient_hosts: ['collector.example', 'feedback.example', 'westus.applicationinsights.azure.com'] });
    noEcho(plan.preview);
    expect(h.saveAzure).not.toHaveBeenCalled(); expect(h.enabled).not.toHaveBeenCalled(); expect(h.test).not.toHaveBeenCalled();
  });
  it('refuses unavailable secret storage without saving', async () => {
    h.status.secureStorage = 'unavailable';
    await expect(prepareTelemetryExport(validateExportChange({ destination: 'azure', connection_string: CS }))).rejects.toThrow(TelemetryExportError);
    expect(h.saveAzure).not.toHaveBeenCalled();
  });
  it('delegates only approved operations and keeps the existing filter preset', async () => {
    const plan = await prepareTelemetryExport(validateExportChange({ destination: 'otlp', headers: [{ name: 'authorization', value: SENTINEL }], detail_level: 'errors', enabled: false, test_connection: true }));
    const check = vi.fn();
    const result = await applyTelemetryExport(plan, check);
    expect(h.saveOtlp).toHaveBeenCalledWith(plan.otlp, expect.objectContaining({ host: 'collector.example' }), expect.any(Object));
    expect(h.filter).toHaveBeenCalledWith('otlp', 'errors', 'all', expect.any(Object));
    expect(h.enabled).toHaveBeenCalledWith('otlp', false, expect.any(Object), expect.any(Object));
    expect(h.test).toHaveBeenCalledWith('otlp', expect.any(Function));
    expect(check).toHaveBeenCalled(); expect(result).toMatchObject({ test: { ok: false, outcome: 'not_accepted', http_status: 401 } }); noEcho(result);
  });
  it('rejects stale state and authorization at the effect boundary', async () => {
    const plan = await prepareTelemetryExport(validateExportChange({ destination: 'azure', enabled: false }));
    h.secrets.connectionString += ';changed=true';
    expect(await applyTelemetryExport(plan, () => {})).toMatchObject({ ok: false, outcome: 'not_applied' });
    expect(h.enabled).not.toHaveBeenCalled();
    const fresh = await prepareTelemetryExport(plan.change);
    const result = await applyTelemetryExport(fresh, () => { throw new Error(SENTINEL); });
    expect(result).toMatchObject({ ok: false }); noEcho(result); expect(h.enabled).not.toHaveBeenCalled();
  });
  it.each([undefined, false])('replaces an enabled OTLP host before applying enabled=%s', async enabled => {
    let entry = h.settings.destinations.find(d => d.kind === 'otlp')!;
    entry.enabled = true;
    h.status.destinations.find(d => d.kind === 'otlp')!.enabled = true;
    const endpoint = `https://replacement.example/${SENTINEL}`;
    const plan = await prepareTelemetryExport(validateExportChange({ destination: 'otlp', endpoint, ...(enabled === undefined ? {} : { enabled }) }));
    expect(plan.preview.recipient_hosts).toEqual(['replacement.example']);
    const effects: string[] = [];
    h.saveOtlp.mockImplementation(async (input, _ack, preconditions) => {
      preconditions.secret.check(); // Original enabled host is still configured here.
      effects.push('save');
      entry = h.settings.destinations.find(d => d.kind === 'otlp')!;
      entry.otlp!.endpoint = input.endpoint;
      preconditions.settings.check(); // Replacement host is now configured.
      return { ok: true };
    });
    h.enabled.mockImplementation(async (_destination, on, _ack, preconditions) => {
      preconditions.settings.check();
      effects.push(on ? 'enable' : 'disable'); entry.enabled = on;
      return { ok: true };
    });
    const result = await applyTelemetryExport(plan, () => {});
    expect(result.ok).toBe(true);
    expect(effects).toEqual(enabled === false ? ['save', 'disable'] : ['save']);
    entry = h.settings.destinations.find(d => d.kind === 'otlp')!;
    expect(entry.otlp!.endpoint).toBe(endpoint); expect(entry.enabled).toBe(enabled !== false);
    noEcho(result);
  });
  it('refuses a third OTLP host outside the approved replacement transition', async () => {
    const entry = h.settings.destinations.find(d => d.kind === 'otlp')!;
    entry.enabled = true;
    const plan = await prepareTelemetryExport(validateExportChange({ destination: 'otlp', endpoint: 'https://replacement.example' }));
    entry.otlp!.endpoint = 'https://unexpected.example';
    expect(await applyTelemetryExport(plan, () => {})).toMatchObject({ ok: false });
    expect(h.saveOtlp).not.toHaveBeenCalled();
  });
  it('reports partial completion and strips secret-bearing errors, results, logs and telemetry attributes', async () => {
    const plan = await prepareTelemetryExport(validateExportChange({ destination: 'azure', connection_string: CS, enabled: false }));
    h.enabled.mockRejectedValue(new Error(SENTINEL));
    const result = await applyTelemetryExport(plan, () => {});
    expect(result).toMatchObject({ ok: false, outcome: 'partially_applied', completed: ['connection_string'] }); noEcho(result);
    h.failRead = true;
    await expect(readTelemetryExport()).rejects.toThrow(TelemetryExportError);
    noEcho(await readTelemetryExport().catch(String));
  });
});
