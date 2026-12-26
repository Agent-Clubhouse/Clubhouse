import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TELEMETRY_SCHEMA_VERSION } from '../../../shared/telemetry/attributes';
import {
  TELEMETRY_DESTINATION_KINDS, type TelemetryDestinationEntry, type TelemetryDestinationKind,
} from '../../../shared/telemetry/settings-types';
import { loadAzureDestination, loadFramebriarDestination, loadOtlpDestination } from '../lazy-chunks';
import type { TelemetrySettings } from '../settings';
import {
  FRAMEBRIAR_NOT_CONNECTED, getBoundFramebriarSession, setBoundFramebriarSession, setFramebriarTelemetrySource,
  type FramebriarTelemetryExport,
} from './framebriar-source';
import { getAdapter, resolveEntry } from './registry';

const factories = vi.hoisted(() => ({
  azure: vi.fn(() => ({})),
  otlp: vi.fn(() => ({})),
  framebriar: vi.fn<(
    config: FramebriarTelemetryExport, ports: () => number[], live: () => FramebriarTelemetryExport | null,
  ) => object>(() => ({})),
}));
vi.mock('../lazy-chunks', () => ({
  loadAzureDestination: vi.fn(async () => ({ createAzureExporters: factories.azure })),
  loadOtlpDestination: vi.fn(async () => ({ createOtlpExporters: factories.otlp })),
  loadFramebriarDestination: vi.fn(async () => ({ createFramebriarExporters: factories.framebriar })),
}));

afterEach(() => {
  setFramebriarTelemetrySource(null);
  setBoundFramebriarSession(null);
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

function entry(kind: TelemetryDestinationKind): TelemetryDestinationEntry {
  return { id: kind, kind, level: 'standard', preset: 'all', enabled: true };
}

const settings: TelemetrySettings = { consentVersion: 1, sampleRate: 1, destinations: [] };
const azureHost = 'westus-1.in.applicationinsights.azure.com';
const connectionString = `InstrumentationKey=00000000-0000-4000-8000-000000000001;IngestionEndpoint=https://${azureHost}/`;
const endpoint = 'https://collector.example:4318/path';
const otlp: TelemetryDestinationEntry = {
  ...entry('otlp'), otlp: { endpoint, headerNames: ['Authorization', 'missing'], temporality: 'delta' },
};
const ctx = { offlineDir: path.resolve('offline'), reservedPorts: () => [1234] };

function feedback(url: string): FramebriarTelemetryExport {
  return { sessionId: 'session', host: 'feedback.example', options: () => ({ url, headers: async () => ({}) }) };
}

describe('destination registry', () => {
  it('maps every shared kind to its own adapter and only Azure to an offline queue', () => {
    const labels: Record<TelemetryDestinationKind, string> = {
      azure: 'Azure Application Insights', otlp: 'OpenTelemetry (OTLP)', framebriar: 'Clubhouse developer',
    };
    for (const kind of TELEMETRY_DESTINATION_KINDS) {
      const adapter = getAdapter(kind);
      expect(adapter.kind).toBe(kind);
      expect(adapter.label).toBe(labels[kind]);
      expect(!!adapter.usesOfflineQueue).toBe(kind === 'azure');
    }
  });

  it('specifies the resource fields, schema and identifier exclusions for Framebriar', () => {
    const adapter = getAdapter('framebriar');
    expect(adapter.copyResourceAttributes).toEqual([
      'clubhouse.ui.chrome', 'clubhouse.channel', 'clubhouse.telemetry.schema', 'os.version', 'clubhouse.electron.version',
    ]);
    expect(adapter.itemAttributes).toEqual({ 'app.telemetry.schema_version': TELEMETRY_SCHEMA_VERSION });
    expect(adapter.dropAttributes).toEqual(['enduser.pseudo.id', 'clubhouse.install.id']);
  });
});

describe('resolveEntry', () => {
  it.each(TELEMETRY_DESTINATION_KINDS)('reports unconfigured %s without loading any exporter', kind => {
    // An entry's stable id need not be the key used to look up its adapter.
    const result = resolveEntry({ ...entry(kind), id: 'destination-1' }, settings, {});
    expect(result.adapter).toBe(getAdapter(kind));
    expect(result.config).toBeNull();
    expect(result.validation).toEqual({ ok: false, reason: kind === 'framebriar' ? 'feedback_not_connected' : 'missing_destination' });
    for (const load of [loadAzureDestination, loadOtlpDestination, loadFramebriarDestination]) {
      expect(load).not.toHaveBeenCalled();
    }
  });

  it('passes legacy settings through to both resolvers until stored secrets take precedence', () => {
    const legacy = { ...settings, legacyDestination: { connectionString, headers: { Authorization: 'legacy' } } };
    const azure = entry('azure');
    expect(resolveEntry(azure, legacy, {}).config).toEqual({ kind: 'azure', connectionString });
    expect(resolveEntry(otlp, legacy, {}).config).toEqual({ kind: 'otlp', endpoint, headers: { Authorization: 'legacy' } });

    const stored = { connectionString: 'invalid', otlpHeaders: { Authorization: 'stored' } };
    expect(resolveEntry(azure, legacy, stored).validation).toEqual({ ok: false, reason: 'invalid_instrumentation_key' });
    expect(resolveEntry(otlp, legacy, stored).config).toEqual({ kind: 'otlp', endpoint, headers: stored.otlpHeaders });
  });

  it('resolves even a disabled Azure entry for validation, keeping the key in the exporter config', () => {
    const disabled = { ...entry('azure'), enabled: false };
    const result = resolveEntry(disabled, settings, { connectionString });
    expect(result.config).toEqual({ kind: 'azure', connectionString });
    expect(result.validation).toEqual({ ok: true, host: azureHost, url: new URL(`https://${azureHost}/`) });
    expect(loadAzureDestination).not.toHaveBeenCalled();
  });

  it('distinguishes an invalid Azure key from a missing one', () => {
    const bad = 'InstrumentationKey=not-valid';
    const result = resolveEntry(entry('azure'), settings, { connectionString: bad });
    expect(result.config).toEqual({ kind: 'azure', connectionString: bad });
    expect(result.validation).toEqual({ ok: false, reason: 'invalid_instrumentation_key' });
  });

  it('resolves only named, available OTLP headers and keeps their values out of validation', () => {
    const secrets = { connectionString, otlpHeaders: { Authorization: 'Bearer example', unrelated: 'other' } };
    const result = resolveEntry(otlp, settings, secrets);
    expect(result.config).toEqual({ kind: 'otlp', endpoint, headers: { Authorization: 'Bearer example' } });
    expect(result.validation).toEqual({ ok: true, host: 'collector.example:4318', url: new URL(endpoint) });
  });

  it('returns the validation failure for an endpoint with embedded credentials', () => {
    const bad = { ...otlp, otlp: { ...otlp.otlp, endpoint: 'https://user:pass@collector.example' } };
    expect(resolveEntry(bad, settings, {}).validation).toEqual({ ok: false, reason: 'credentials_in_url' });
  });

  it.each([
    ['not a URL', 'invalid_url'], ['http://localhost/traces', 'https_required'],
  ])('rejects Framebriar trace endpoint %j', (url, reason) => {
    setFramebriarTelemetrySource(() => feedback(url));
    expect(resolveEntry(entry('framebriar'), settings, {}).validation).toEqual({ ok: false, reason });
  });

  it('validates the traces URL against HTTPS without requesting the Feedback token', () => {
    const headers = vi.fn(async () => ({ Authorization: 'private' }));
    const options = vi.fn((signal: string) => ({ url: 'https://ingest.example/' + signal, headers }));
    const config = { sessionId: 'session', host: 'feedback.example', options };
    setFramebriarTelemetrySource(() => config);
    const result = resolveEntry(entry('framebriar'), settings, { connectionString });
    expect(result.config).toBe(config);
    expect(result.validation).toEqual({ ok: true, host: 'feedback.example', url: new URL('https://ingest.example/traces') });
    expect(headers).not.toHaveBeenCalled();
  });
});

describe('lazy exporter setup', () => {
  it('passes Azure only its connection string and offline directory', async () => {
    const azure = entry('azure');
    const { adapter, config } = resolveEntry(azure, settings, { connectionString });
    const result = await adapter.createExporters(config, azure, ctx);
    expect(factories.azure).toHaveBeenCalledExactlyOnceWith({ connectionString, storageDirectory: ctx.offlineDir });
    expect(result).toBe(factories.azure.mock.results[0].value);
  });

  it.each(['delta', 'cumulative'])('passes OTLP the headers, port guard and %s temporality', async temporality => {
    const headers = { Authorization: 'key' };
    const { adapter, config } = resolveEntry(otlp, settings, { otlpHeaders: headers });
    const result = await adapter.createExporters(config, temporality === 'delta' ? otlp : entry('otlp'), ctx);
    expect(factories.otlp).toHaveBeenCalledExactlyOnceWith({ endpoint, headers, reservedPorts: ctx.reservedPorts, temporality });
    expect(result).toBe(factories.otlp.mock.results[0].value);
  });

  it('binds the Feedback session and supplies a live source that observes disconnects', async () => {
    const config = feedback('https://feedback.example/traces');
    setFramebriarTelemetrySource(() => config);
    const result = await getAdapter('framebriar').createExporters(config, entry('framebriar'), ctx);
    expect(getBoundFramebriarSession()).toBe('session');
    expect(factories.framebriar).toHaveBeenCalledExactlyOnceWith(config, ctx.reservedPorts, expect.any(Function));
    expect(result).toBe(factories.framebriar.mock.results[0].value);
    const live = factories.framebriar.mock.calls[0][2];
    expect(live()).toBe(config);
    setFramebriarTelemetrySource(null);
    expect(live()).toBeNull();
  });
});

describe('failure descriptions', () => {
  const failure = { ok: false, signal: 'traces' as const, at: 1 };

  it.each([
    ['azure', 400, /400.*instrumentation key/],
    ['azure', 401, /401.*Local authentication/],
    ['azure', 403, /403.*Local authentication/],
    ['framebriar', 401, /401.*Reconnect Feedback/],
    ['framebriar', 403, /403.*developer/],
  ] as const)('describes %s HTTP %i without echoing export errors', (kind, httpStatus, expected) => {
    const message = getAdapter(kind).describeFailure({ ...failure, httpStatus, errorMessage: 'private' });
    expect(message).toMatch(expected);
    expect(message).not.toContain('private');
  });

  it('only diagnoses disconnected Feedback for the matching transport error without HTTP status', () => {
    const describeFailure = getAdapter('framebriar').describeFailure;
    const disconnected = { ...failure, errorMessage: FRAMEBRIAR_NOT_CONNECTED };
    expect(describeFailure(disconnected)).toMatch(/reconnects/);
    expect(describeFailure({ ...disconnected, httpStatus: 500 })).toBeUndefined();
    expect(describeFailure(failure)).toBeUndefined();
    expect(getAdapter('azure').describeFailure(disconnected)).toBeUndefined();
  });
});
