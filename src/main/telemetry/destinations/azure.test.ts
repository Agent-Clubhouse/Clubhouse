import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigurationManager } from '../../../../node_modules/@azure/monitor-opentelemetry-exporter/dist/commonjs/_configuration/configurationManager.js';
import { createAzureExporters, isOneSettingsNeutralized, neutralizeOneSettings } from './azure';

const flags = [
  'APPLICATION_INSIGHTS_NO_STATSBEAT',
  'APPLICATIONINSIGHTS_STATSBEAT_DISABLED',
  'APPLICATIONINSIGHTS_SDKSTATS_DISABLED',
];
const readFlags = () => flags.map(key => process.env[key]);
const options = { connectionString: 'InstrumentationKey=test', storageDirectory: 'offline-queue' };
const manager = ConfigurationManager.getInstance();
const internals = manager as unknown as { worker?: { shutdown(): void } };
const onLogConstruction = vi.fn();

// Observe construction without starting the SDK's exporters or any network activity.
vi.mock('@azure/monitor-opentelemetry-exporter', () => {
  class Exporter {
    flags = readFlags();
    worker = internals.worker;
    constructor(readonly options: unknown) {}
  }
  return {
    AzureMonitorTraceExporter: class extends Exporter { signal = 'trace'; },
    AzureMonitorMetricExporter: class extends Exporter { signal = 'metric'; },
    AzureMonitorLogExporter: class extends Exporter {
      signal = 'log';
      constructor(opts: unknown) {
        super(opts);
        onLogConstruction();
      }
    },
  };
});

beforeEach(() => {
  vi.stubEnv(flags[0], 'false');
  vi.stubEnv(flags[1], undefined);
  vi.stubEnv(flags[2], '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  manager.shutdown();
});

describe('Azure exporters', () => {
  it('suppresses secondary telemetry before all three constructors and restores the environment', () => {
    const exporters = createAzureExporters(options);
    expect(isOneSettingsNeutralized()).toBe(true);
    const common = {
      options: { ...options, disableOfflineStorage: false },
      flags: ['true', 'true', 'true'],
      worker: expect.objectContaining({ shutdown: expect.any(Function) }),
    };
    expect(exporters).toEqual({
      spanExporter: { ...common, signal: 'trace' },
      metricExporter: { ...common, signal: 'metric' },
      logExporter: { ...common, signal: 'log' },
    });
    expect(readFlags()).toEqual(['false', undefined, '']);
  });

  it('stops an existing worker without resetting the SDK again on repeat calls', () => {
    // SDK shutdown clears callbacks as well as stopping the worker.
    const reset = vi.spyOn(manager, 'shutdown');
    const shutdown = vi.fn();
    internals.worker = { shutdown };
    expect(isOneSettingsNeutralized()).toBe(false);
    neutralizeOneSettings();
    expect(shutdown).toHaveBeenCalledOnce();
    expect(Object.isFrozen(internals.worker)).toBe(true);
    neutralizeOneSettings();
    expect(reset).toHaveBeenCalledOnce();
    expect(isOneSettingsNeutralized()).toBe(true);
  });

  it('stops a polling worker installed during construction of the last exporter', () => {
    const shutdown = vi.fn();
    onLogConstruction.mockImplementationOnce(() => { internals.worker = { shutdown }; });
    createAzureExporters(options);
    expect(shutdown).toHaveBeenCalledOnce();
    expect(isOneSettingsNeutralized()).toBe(true);
  });

  it('restores flags when an exporter throws', () => {
    const failure = new Error('construction failed');
    onLogConstruction.mockImplementationOnce(() => { throw failure; });
    expect(() => createAzureExporters(options)).toThrow(failure);
    expect(readFlags()).toEqual(['false', undefined, '']);
  });
});
