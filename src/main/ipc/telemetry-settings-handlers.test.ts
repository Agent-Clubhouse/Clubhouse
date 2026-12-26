import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc-channels';
import { createMockHostEvent, installTestHostEntryUrl, TEST_HOST_ENTRY_URL } from './__test-utils__/mock-host-event';
import { HOST_SENDER_REFUSED_ERROR, setHostEntryUrl } from './host-sender';
import { registerTelemetrySettingsHandlers } from './telemetry-settings-handlers';

const channels = IPC.TELEMETRY_SETTINGS;
type Handler = (...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => handlers.set(channel, handler) },
  BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false }) },
}));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
const control = vi.hoisted(() => ({
  getStatus: vi.fn(), saveAzureConnectionString: vi.fn(), clearAzureConnectionString: vi.fn(),
  saveOtlpConfig: vi.fn(), clearOtlpConfig: vi.fn(), setEnabled: vi.fn(), setFilter: vi.fn(),
  setAdvanced: vi.fn(), sendTest: vi.fn(), getPreview: vi.fn(), resetInstallId: vi.fn(),
  clearOfflineQueue: vi.fn(), deleteLocalData: vi.fn(), resumeExport: vi.fn(),
}));
vi.mock('../telemetry/control', () => control);

function invoke(channel: string, ...args: unknown[]) {
  return handlers.get(channel)!(createMockHostEvent(), ...args);
}

beforeEach(() => {
  installTestHostEntryUrl();
  registerTelemetrySettingsHandlers();
});

afterEach(() => {
  handlers.clear();
  setHostEntryUrl(null);
});

describe('telemetry settings IPC', () => {
  it('refuses subframes on every channel before validation or control calls', () => {
    const frame = createMockHostEvent({ subframeUrl: TEST_HOST_ENTRY_URL });
    for (const channel of Object.values(channels)) {
      expect(() => handlers.get(channel)!(frame)).toThrow(HOST_SENDER_REFUSED_ERROR);
    }
    for (const operation of Object.values(control)) expect(operation).not.toHaveBeenCalled();
  });

  it.each([
    [channels.GET_STATUS, control.getStatus],
    [channels.CLEAR_AZURE, control.clearAzureConnectionString],
    [channels.CLEAR_OTLP, control.clearOtlpConfig],
    [channels.GET_PREVIEW, control.getPreview],
    [channels.RESET_ID, control.resetInstallId],
    [channels.CLEAR_OFFLINE, control.clearOfflineQueue],
    [channels.DELETE_LOCAL_DATA, control.deleteLocalData],
    [channels.RESUME, control.resumeExport],
  ] as const)('returns the control result for %s without forwarding event data', (channel, operation) => {
    const result = { ok: true };
    operation.mockReturnValue(result);
    expect(invoke(channel)).toBe(result);
    expect(operation).toHaveBeenCalledExactlyOnceWith();
  });

  it.each([1, 4096])('forwards a %i-character Azure connection string without acknowledgements', (length) => {
    const connection = 'a'.repeat(length);
    invoke(channels.SAVE_AZURE, connection);
    expect(control.saveAzureConnectionString).toHaveBeenCalledExactlyOnceWith(connection, undefined);
  });

  it('accepts OTLP fields at the limits, including a header that keeps its stored value', () => {
    const config = {
      endpoint: 'e'.repeat(2048),
      headers: [
        { name: 'n'.repeat(128), value: 'v'.repeat(8192) },
        ...Array.from({ length: 19 }, (_, i) => ({ name: `x-${i}` })),
      ],
    };
    const ack = { host: 'h'.repeat(300), consent: true, weakStorage: false };
    invoke(channels.SAVE_OTLP, config, ack);
    expect(control.saveOtlpConfig).toHaveBeenCalledExactlyOnceWith(config, ack);
  });

  it.each([
    [channels.SET_ENABLED, control.setEnabled, ['otlp', false, { consent: true }]],
    [channels.SET_ENABLED, control.setEnabled, ['azure', true, { host: 'azure.example', followHost: 'f'.repeat(300), consent: true }]],
    [channels.SET_FILTER, control.setFilter, ['azure', 'detailed', 'user_activity']],
    [channels.SET_ADVANCED, control.setAdvanced, [{ sampleRate: 0.5 }]],
    [channels.SET_ADVANCED, control.setAdvanced, [{ otlpTemporality: 'delta' }]],
    [channels.SET_ADVANCED, control.setAdvanced, [{ otlpTemporality: 'cumulative' }]],
    [channels.SEND_TEST, control.sendTest, ['framebriar']],
  ] as const)('passes %s arguments and the control result through (%#)', (channel, operation, args) => {
    const result = { ok: true };
    operation.mockReturnValue(result);
    expect(invoke(channel, ...args)).toBe(result);
    expect(operation).toHaveBeenCalledExactlyOnceWith(...args);
  });

  it.each([
    [channels.SAVE_AZURE, 'arg1 must be at least', ['']],
    [channels.SAVE_AZURE, 'arg1 must be at most', ['a'.repeat(4097)]],
    [channels.SAVE_AZURE, 'arg2.extra: is not a recognized field', ['connection', { consent: true, extra: true }]],
    [channels.SET_ENABLED, 'arg3.consent: must be a boolean', ['azure', true, { consent: 'yes' }]],
    [channels.SET_ENABLED, 'arg3.weakStorage: must be a boolean', ['otlp', true, { weakStorage: 1 }]],
    [channels.SET_ENABLED, 'arg3.host: must be a host string', ['azure', true, { host: 42 }]],
    [channels.SET_ENABLED, 'arg3.host: must be a host string', ['azure', true, { host: 'h'.repeat(301) }]],
    [channels.SET_ENABLED, 'arg3.followHost: must be a host string', ['azure', true, { followHost: true }]],
    [channels.SET_ENABLED, 'arg3.followHost: must be a host string', ['azure', true, { followHost: 'f'.repeat(301) }]],
    [channels.SET_ENABLED, 'arg3.extra: is not a recognized field', ['azure', true, { followHost: 'feedback.example', extra: true }]],
    [channels.SET_ENABLED, 'arg2 must be a boolean', ['azure', 1]],
    [channels.SEND_TEST, 'arg1: must be one of', ['unknown']],
    [channels.SET_FILTER, 'arg2: must be errors', ['azure', 'verbose', 'all']],
    [channels.SET_FILTER, 'arg3: must be one of', ['azure', 'standard', 'other']],
    [channels.SAVE_OTLP, 'arg1.endpoint: must be a string', [{ endpoint: 1, headers: [] }]],
    [channels.SAVE_OTLP, 'arg1.endpoint: must be a string', [{ endpoint: 'e'.repeat(2049), headers: [] }]],
    [channels.SAVE_OTLP, 'arg1.headers: must be an array', [{ endpoint: '', headers: Array(21).fill({ name: 'x' }) }]],
    [channels.SAVE_OTLP, 'arg1.headers: must be an array', [{ endpoint: '', headers: {} }]],
    [channels.SAVE_OTLP, 'arg1.headers[0].name: must be a string', [{ endpoint: '', headers: [null] }]],
    [channels.SAVE_OTLP, 'arg1.headers[0].name: must be a string', [{ endpoint: '', headers: [{ name: 1 }] }]],
    [channels.SAVE_OTLP, 'arg1.headers[0].name: must be a string',
      [{ endpoint: '', headers: [{ name: 'n'.repeat(129) }] }]],
    [channels.SAVE_OTLP, 'arg1.headers[1].value: must be a string',
      [{ endpoint: '', headers: [{ name: 'x' }, { name: 'y', value: false }] }]],
    [channels.SAVE_OTLP, 'arg1.headers[0].value: must be a string',
      [{ endpoint: '', headers: [{ name: 'x', value: 'v'.repeat(8193) }] }]],
    [channels.SET_ADVANCED, 'arg1.sampleRate: must be a number', [{ sampleRate: false }]],
    [channels.SET_ADVANCED, 'arg1.otlpTemporality: must be cumulative or delta', [{ otlpTemporality: '' }]],
  ] as const)('rejects %s before dispatch (%s, case %#)', (channel, message, args) => {
    expect(() => invoke(channel, ...args)).toThrow(message);
    for (const operation of Object.values(control)) expect(operation).not.toHaveBeenCalled();
  });
});
