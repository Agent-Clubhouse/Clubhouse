import { describe, expect, it, vi } from 'vitest';
import * as wire from '../../shared/remote-telemetry-parity';
import { TELEMETRY_LEVELS } from '../../shared/telemetry/attributes';
import { TELEMETRY_DESTINATION_KINDS, TELEMETRY_FILTER_PRESETS } from '../../shared/telemetry/settings-types';
import type { HostSend } from './annex-host-call';
import { telemetryParityCalls } from './annex-telemetry-parity-client';

const machine = 'studio';
const destination: wire.RemoteTelemetryDestinationStatus = {
  id: 'azure', kind: 'azure', label: 'Azure', enabled: true, level: 'standard', preset: 'all',
  configured: true, active: true, health: { state: 'ok' }, offlineQueue: false,
};
const status: wire.RemoteTelemetryStatus = {
  exportPaused: false, enabled: true, running: true, destinations: [destination], sampleRate: 0.5,
  azure: { configured: true }, otlp: { configured: false, temporality: 'cumulative' },
  consentAccepted: true, secureStorage: 'available', weakStorageAccepted: false, offlineItems: 0,
};
const saved = { ok: true, status };
const otlp = { endpoint: 'https://collector.example', headers: [{ name: 'x-id', value: 'abc' }] };

function client(reply: unknown = saved) {
  const send = vi.fn<HostSend>().mockResolvedValue(reply);
  return { send, ...telemetryParityCalls(send) };
}

describe('remote telemetry status', () => {
  it('gets public status and strips host-only fields from every level', async () => {
    const health = { state: 'failing', lastSuccessAt: 0, lastFailureAt: 123, message: 'Offline' };
    const expected = {
      ...status, destinations: [{ ...destination, health, userOff: false }], offlineItems: 4,
      installId: 'install-1', lastError: 'Retrying', secureStorage: 'weak',
      otlp: { configured: true, temporality: 'delta' },
    };
    const noisy = {
      ...expected, pausedFileCopy: '/host', hashSalt: 'private',
      destinations: [{ ...expected.destinations[0], host: 'private', health: { ...health, debug: 'private' } }],
      azure: { ...expected.azure, ikeyLast4: 'abcd' },
      otlp: { ...expected.otlp, endpoint: 'private', headers: otlp.headers },
    };
    const api = client({ status: noisy });
    await expect(api.requestAppTelemetryStatus(machine)).resolves.toStrictEqual(expected);
    expect(api.send).toHaveBeenCalledExactlyOnceWith(machine, 'GET', wire.TELEMETRY_STATUS_PATH, undefined);
  });

  it('accepts all published destination, level, preset and health choices without adding absent fields', async () => {
    const destinations = [
      ...TELEMETRY_DESTINATION_KINDS.map(kind => ({ ...destination, kind, id: kind })),
      ...TELEMETRY_LEVELS.map(level => ({ ...destination, level })),
      ...TELEMETRY_FILTER_PRESETS.map(preset => ({ ...destination, preset })),
      ...['off', 'pending', 'ok', 'failing', 'error'].map(state => ({ ...destination, health: { state } })),
    ];
    const expected = { ...status, destinations, secureStorage: 'unavailable' };
    await expect(client({ status: expected }).requestAppTelemetryStatus(machine)).resolves.toStrictEqual(expected);
  });

  it.each<[keyof wire.RemoteTelemetryStatus, unknown]>([
    ['exportPaused', 0], ['enabled', 1], ['running', 'yes'], ['consentAccepted', 1], ['weakStorageAccepted', 0],
    ['sampleRate', Infinity], ['destinations', {}], ['azure', { configured: 'yes' }],
    ['otlp', { configured: 0, temporality: 'delta' }], ['otlp', { configured: true, temporality: 'instant' }],
    ['secureStorage', 'ok'], ['installId', 123], ['lastError', false],
    ['offlineItems', -1], ['offlineItems', 1.5], ['offlineItems', Number.MAX_SAFE_INTEGER + 1],
  ])('refuses status with %s set to %o', async (field, value) => {
    const api = client({ status: { ...status, [field]: value } });
    await expect(api.requestAppTelemetryStatus(machine)).rejects.toThrow('Invalid telemetry status response');
  });

  it.each<[keyof wire.RemoteTelemetryDestinationStatus, unknown]>([
    ['id', 1], ['label', false], ['kind', 'custom'], ['level', 'trace'], ['preset', 'custom'],
    ['enabled', 'yes'], ['configured', 1], ['active', 0], ['offlineQueue', 'no'], ['userOff', 'true'],
    ['health', { state: 'unknown' }], ['health', { lastSuccessAt: '0', state: 'ok' }],
    ['health', { lastFailureAt: NaN, state: 'error' }], ['health', { message: 42, state: 'error' }],
  ])('rejects the whole answer when a later destination has %s set to %o', async (field, value) => {
    const destinations = [destination, { ...destination, [field]: value }];
    const api = client({ status: { ...status, destinations } });
    await expect(api.requestAppTelemetryStatus(machine)).rejects.toThrow('Invalid telemetry status response');
  });
});

describe('save and clear replies', () => {
  const confirmation = { ok: false, reason: 'needs_confirmation', needs: ['consent', 'destination', 'weak_storage'], status };

  it('keeps only allowlisted confirmation needs on both saves', async () => {
    const api = client({ ...confirmation, host: 'private', message: 'extra' });
    await expect(api.requestAppTelemetrySaveAzure(machine, 'key')).resolves.toStrictEqual(confirmation);
    await expect(api.requestAppTelemetrySaveOtlp(machine, otlp)).resolves.toStrictEqual(confirmation);
    expect(api.send.mock.calls).toStrictEqual([
      [machine, 'POST', wire.TELEMETRY_SAVE_AZURE_PATH, { connectionString: 'key' }],
      [machine, 'POST', wire.TELEMETRY_SAVE_OTLP_PATH, otlp],
    ]);
  });

  it('rejects an unknown need even with a valid refusal message', async () => {
    const api = client({ ...confirmation, needs: ['consent', 'other'], message: 'fallback' });
    await expect(api.requestAppTelemetrySaveAzure(machine, 'key')).rejects.toThrow('Invalid telemetry save-azure response');
    await expect(api.requestAppTelemetrySaveOtlp(machine, otlp)).rejects.toThrow('Invalid telemetry save-otlp response');
  });

  it.each([
    ['success', saved, { reason: 'needs_confirmation', needs: ['consent'] }],
    ['another reason', { ok: false, reason: 'busy', message: 'Retry', status }, { needs: ['consent'] }],
    ['non-array needs', { ok: false, reason: 'needs_confirmation', message: 'Retry', status }, { needs: 'consent' }],
  ] as const)('decodes an ordinary action on %s despite confirmation fields', async (_, action, extras) => {
    const api = client({ ...action, ...extras });
    await expect(api.requestAppTelemetrySaveAzure(machine, 'key')).resolves.toStrictEqual(action);
  });

  it('posts empty clear bodies and projects success and refusal replies', async () => {
    const api = client({ ...saved, connectionString: 'private' });
    await expect(api.requestAppTelemetryClearAzure(machine)).resolves.toStrictEqual(saved);
    const refusal = { ok: false, reason: 'busy', message: 'Try later', status };
    api.send.mockResolvedValue({ ...refusal, endpoint: 'private' });
    await expect(api.requestAppTelemetryClearOtlp(machine)).resolves.toStrictEqual(refusal);
    expect(api.send.mock.calls).toStrictEqual([
      [machine, 'POST', wire.TELEMETRY_CLEAR_AZURE_PATH, {}],
      [machine, 'POST', wire.TELEMETRY_CLEAR_OTLP_PATH, {}],
    ]);
  });

  it('never accepts a save confirmation in place of a clear result', async () => {
    const api = client(confirmation);
    await expect(api.requestAppTelemetryClearAzure(machine)).rejects.toThrow('Invalid telemetry clear-azure response');
    await expect(api.requestAppTelemetryClearOtlp(machine)).rejects.toThrow('Invalid telemetry clear-otlp response');
  });

  it.each([
    { ok: 'false', reason: 'busy', message: 'Retry' }, { ok: false, reason: 1, message: 'Retry' },
    { ok: false, reason: 'busy' }, { ok: true, status: {} },
  ])('refuses a malformed action %j', async reply => {
    const api = client({ status, ...reply });
    await expect(api.requestAppTelemetryClearAzure(machine)).rejects.toThrow('Invalid telemetry clear-azure response');
  });
});

describe('telemetry save inputs', () => {
  // One two-byte character keeps a one-byte overflow within the UTF-16 length limit.
  const atLimit = (bytes: number) => 'é' + 'x'.repeat(bytes - 2);
  const host = atLimit(wire.MAX_TELEMETRY_ACK_HOST_BYTES);
  const connectionString = atLimit(wire.MAX_AZURE_CONNECTION_STRING_BYTES);
  const endpoint = atLimit(wire.MAX_OTLP_ENDPOINT_BYTES);
  const name = atLimit(wire.MAX_OTLP_HEADER_NAME_BYTES);
  const value = atLimit(wire.MAX_OTLP_HEADER_VALUE_BYTES);

  it('accepts the Azure and host byte limits and copies the acknowledgement', async () => {
    const ack = { host, weakStorage: false };
    const api = client();
    await api.requestAppTelemetrySaveAzure(machine, connectionString, ack);
    expect(api.send).toHaveBeenCalledExactlyOnceWith(machine, 'POST', wire.TELEMETRY_SAVE_AZURE_PATH, { connectionString, ack });
    expect(api.send.mock.calls[0][3].ack).not.toBe(ack);
  });

  it.each<[string, unknown]>([
    ['empty host', { host: '' }], ['oversize host', { host: host + 'x' }],
    ['non-boolean weakStorage', { weakStorage: 1 }], ['unknown key', { host, consent: true }], ['list', []], ['null', null],
  ])('refuses %s in acknowledgements before transport', async (_, ack) => {
    const api = client();
    await expect(api.requestAppTelemetrySaveOtlp(machine, otlp, ack as wire.RemoteTelemetrySaveAcknowledgements))
      .rejects.toThrow('Invalid telemetry acknowledgements');
    expect(api.send).not.toHaveBeenCalled();
  });

  it.each([['blank', '  \t '], ['one byte over', connectionString + 'x']])('refuses an Azure string that is %s', async (_, input) => {
    const api = client();
    await expect(api.requestAppTelemetrySaveAzure(machine, input)).rejects.toThrow('Invalid Azure connection string');
    expect(api.send).not.toHaveBeenCalled();
  });

  it('allows exact OTLP limits and empty header fields and sends only named input fields', async () => {
    const headers = Array.from({ length: wire.MAX_OTLP_HEADERS }, (_, i) => i ? { name: '', value: '' } : { name, value });
    const input = { endpoint, headers, extra: true };
    const ack = { weakStorage: true };
    const api = client();
    await api.requestAppTelemetrySaveOtlp(machine, input, ack);
    expect(api.send).toHaveBeenCalledExactlyOnceWith(machine, 'POST', wire.TELEMETRY_SAVE_OTLP_PATH, { endpoint, headers, ack });
  });

  it.each<[string, unknown]>([
    ['blank endpoint', { ...otlp, endpoint: ' \n' }], ['oversize endpoint', { ...otlp, endpoint: endpoint + 'x' }],
    ['null input', null], ['array-like headers', { endpoint, headers: { length: 0 } }],
    ['too many headers', { endpoint, headers: Array(wire.MAX_OTLP_HEADERS + 1).fill(otlp.headers[0]) }],
  ])('rejects %s before transport', async (_, input) => {
    const api = client();
    await expect(api.requestAppTelemetrySaveOtlp(machine, input as wire.RemoteTelemetryOtlpConfigInput))
      .rejects.toThrow('Invalid OTLP configuration');
    expect(api.send).not.toHaveBeenCalled();
  });

  it.each<[string, unknown]>([
    ['null', null], ['extra field', { name, value, secret: true }], ['missing value', { name }],
    ['non-string name', { name: 42, value }], ['non-string value', { name, value: 42 }],
    ['oversize name', { name: name + 'x', value }], ['oversize value', { name, value: value + 'x' }],
  ])('rejects a later header with %s before transport', async (_, header) => {
    const api = client();
    const headers = [...otlp.headers, header as wire.RemoteTelemetryOtlpHeaderInput];
    await expect(api.requestAppTelemetrySaveOtlp(machine, { endpoint, headers })).rejects.toThrow('Invalid OTLP header');
    expect(api.send).not.toHaveBeenCalled();
  });
});
