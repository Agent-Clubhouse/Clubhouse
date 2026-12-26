import { describe, expect, it } from 'vitest';
import { telemetryParityCalls } from '../main/services/annex-telemetry-parity-client';
import {
  extractAzureConnectionStringHost, extractOtlpEndpointHost, isValidTelemetryDestinationKind,
  MAX_AZURE_CONNECTION_STRING_BYTES,
  TELEMETRY_PARITY_SAVE_AZURE_MAX_BYTES, TELEMETRY_PARITY_SAVE_OTLP_MAX_BYTES,
  TELEMETRY_CLEAR_AZURE_PATH, TELEMETRY_CLEAR_OTLP_PATH, TELEMETRY_SAVE_AZURE_PATH,
  TELEMETRY_SAVE_OTLP_PATH, TELEMETRY_STATUS_PATH, type RemoteTelemetryStatus,
} from './remote-telemetry-parity';

describe('telemetry wire contract', () => {
  it('keeps the five v1 routes separate', () => {
    expect(TELEMETRY_STATUS_PATH).toBe('/api/v1/app/telemetry/status');
    expect(TELEMETRY_SAVE_AZURE_PATH).toBe('/api/v1/app/telemetry/azure');
    expect(TELEMETRY_CLEAR_AZURE_PATH).toBe('/api/v1/app/telemetry/azure/clear');
    expect(TELEMETRY_SAVE_OTLP_PATH).toBe('/api/v1/app/telemetry/otlp');
    expect(TELEMETRY_CLEAR_OTLP_PATH).toBe('/api/v1/app/telemetry/otlp/clear');
  });

  it('distinguishes raw field limits from JSON body budgets', () => {
    expect(MAX_AZURE_CONNECTION_STRING_BYTES).toBe(4096);
    expect(TELEMETRY_PARITY_SAVE_AZURE_MAX_BYTES).toBe(32_768);
    expect(TELEMETRY_PARITY_SAVE_OTLP_MAX_BYTES).toBe(1_048_576);
  });

  it('accepts only exact destination kinds', () => {
    for (const kind of ['azure', 'otlp', 'framebriar']) expect(isValidTelemetryDestinationKind(kind)).toBe(true);
    for (const other of ['Azure', 'otlp ', 'other', '', ['azure'], null, undefined, 1]) {
      expect(isValidTelemetryDestinationKind(other)).toBe(false);
    }
  });
});

describe('local confirmation hosts', () => {
  // URL already ignores outer ASCII spaces. Non-breaking spaces require the explicit trim.
  it('uses the last ingestion endpoint, ignoring malformed parts and unrelated URLs', () => {
    const input = [
      'IngestionEndpoint=https://old.test', 'ignored', '=nothing',
      '  InGeStIoNEndpoint =\u00a0https://USER:pass@Example.TEST:8443/a?x=y\u00a0',
      'OtherIngestionEndpoint=https://other.test', 'InstrumentationKey=value',
    ].join(';');
    expect(extractAzureConnectionStringHost(input)).toBe('example.test:8443');
  });

  it('recognizes HTTPS and omits its default port with no spaces around the equals sign', () => {
    expect(extractAzureConnectionStringHost('IngestionEndpoint=https://east.test:443/path')).toBe('east.test');
  });

  it.each([
    'LiveEndpoint=https://host.test',
    'IngestionEndpoint=https://old.test;IngestionEndpoint= ',
    'IngestionEndpoint=not a url',
    'IngestionEndpoint=file:///local',
  ])('omits unusable Azure hosts for %s', input => {
    expect(extractAzureConnectionStringHost(input)).toBeUndefined();
  });

  it('reports only the OTLP host and non-default port', () => {
    expect(extractOtlpEndpointHost('\u00a0https://user:pw@Host.TEST:443/v1/traces?q=1#f\u00a0')).toBe('host.test');
    expect(extractOtlpEndpointHost('http://[::1]:4318/path')).toBe('[::1]:4318');
    expect(extractOtlpEndpointHost('relative/path')).toBeUndefined();
    expect(extractOtlpEndpointHost('file:///local')).toBeUndefined();
  });
});

// The shared module publishes the caps. Exercise their enforcement through the real
// client with an in-memory transport, without contacting a host or storing anything.
describe('telemetry limits at the client boundary', () => {
  const status: RemoteTelemetryStatus = {
    exportPaused: false, enabled: false, running: false, destinations: [], sampleRate: 1,
    azure: { configured: false }, otlp: { configured: false, temporality: 'delta' },
    consentAccepted: false, secureStorage: 'available', weakStorageAccepted: false, offlineItems: 0,
  };

  it('admits a 4096-byte Azure field and refuses one more byte before sending', async () => {
    const full = 'InstrumentationKey=' + 'é'.repeat(2038) + 'x';
    expect(Buffer.byteLength(full, 'utf8')).toBe(MAX_AZURE_CONNECTION_STRING_BYTES);
    const sent: unknown[] = [];
    const client = telemetryParityCalls(async (_, _method, _path, body) => {
      sent.push(body);
      return { ok: false, reason: 'needs_confirmation', needs: ['consent'], status: { ...status, host: 'private' } };
    });
    await expect(client.requestAppTelemetrySaveAzure('peer', full)).resolves.toStrictEqual({
      ok: false, reason: 'needs_confirmation', needs: ['consent'], status,
    });
    await expect(client.requestAppTelemetrySaveAzure('peer', full + 'x')).rejects.toThrow('Invalid Azure connection string');
    expect(sent).toEqual([{ connectionString: full }]);
  });

  it('checks each OTLP field, header count and acknowledgement independently', async () => {
    const client = telemetryParityCalls(async () => ({ ok: false, reason: 'refused', message: 'Unavailable', status }));
    const endpoint = 'https://a.test/' + 'é'.repeat(1016) + 'x'; // 2048 UTF-8 bytes
    const header = { name: 'a'.repeat(128), value: 'é'.repeat(4096) };
    const headers = Array.from({ length: 20 }, () => header);
    const ack = { host: 'é'.repeat(150) };
    await expect(client.requestAppTelemetrySaveOtlp('peer', { endpoint, headers }, ack)).resolves.toStrictEqual({
      ok: false, reason: 'refused', message: 'Unavailable', status,
    });
    for (const input of [{ endpoint: endpoint + 'x', headers }, { endpoint, headers: [...headers, header] }]) {
      await expect(client.requestAppTelemetrySaveOtlp('peer', input)).rejects.toThrow('Invalid OTLP configuration');
    }
    for (const extra of [{ name: header.name + 'x' }, { value: header.value + 'x' }]) {
      await expect(client.requestAppTelemetrySaveOtlp('peer', { endpoint, headers: [{ ...header, ...extra }] }))
        .rejects.toThrow('Invalid OTLP header');
    }
    await expect(client.requestAppTelemetrySaveOtlp('peer', { endpoint, headers }, { host: ack.host + 'x' }))
      .rejects.toThrow('Invalid telemetry acknowledgements');
  });
});
