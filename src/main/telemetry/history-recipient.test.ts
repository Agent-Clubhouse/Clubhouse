import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TelemetrySettings } from './settings';
import type { TelemetrySecrets } from './secret-store';
import type { TelemetryRuntime } from './types';

const state = vi.hoisted(() => ({
  settings: {} as TelemetrySettings,
  secrets: {} as TelemetrySecrets,
  delivered: [] as Array<{ owner: string; count: number }>,
  queued: [] as Array<{ owner: string; send(): void }>,
  hold: false,
  fail: false,
  pauses: [] as Array<() => void>,
  scanGate: undefined as Promise<void> | undefined,
  readGate: undefined as Promise<void> | undefined,
  sdkGate: undefined as Promise<void> | undefined,
  secretGate: undefined as Promise<void> | undefined,
  secretStarted: 0,
  beforeMetadata: undefined as (() => void) | undefined,
}));
const T0 = Date.parse('2026-11-08T10:00:00.000Z');
const FILE = '/history-sentinel/telemetry-2026-11-08T10-00-00.000.jsonl';
const lines = () => [
  JSON.stringify({ t: 'session', v: 4, ts: new Date(T0).toISOString(), scope: 'clubhouse', temporality: 'delta' }),
  ...Array.from({ length: 300 }, (_, i) => JSON.stringify({
    t: 'event', ts: new Date(T0 + i + 1).toISOString(), name: 'clubhouse.audit.setting', severity: 'info', attrs: {},
  })),
];

vi.mock('./settings', async (original) => ({
  ...await original<typeof import('./settings')>(),
  getTelemetrySettings: () => state.settings,
  updateTelemetrySettings: async (fn: (s: TelemetrySettings) => TelemetrySettings, precondition?: { check(): void }) => {
    precondition?.check();
    state.beforeMetadata?.();
    state.settings = fn(state.settings);
    return state.settings;
  },
  migrateLegacySecrets: async () => true,
  recordExportOptIn: async () => {},
}));
vi.mock('./secret-store', () => ({
  readSecrets: async () => state.secrets,
  getSecureStorageState: async () => 'available',
  updateSecrets: async (fn: (s: TelemetrySecrets) => TelemetrySecrets) => {
    state.secretStarted++;
    if (state.secretGate) await state.secretGate;
    state.secrets = fn(state.secrets);
    return state.secrets;
  },
}));
vi.mock('fs/promises', async (original) => {
  const actual = await original<typeof import('fs/promises')>();
  return { ...actual,
    stat: async (file: string, ...args: unknown[]) => file === FILE ? { size: 1000, mtimeMs: T0 + 1000 } : Reflect.apply(actual.stat, actual, [file, ...args]),
    readFile: async (file: string, ...args: unknown[]) => {
      if (file !== FILE) return Reflect.apply(actual.readFile, actual, [file, ...args]);
      if (state.readGate) await state.readGate;
      return lines().join('\n');
    },
  };
});
vi.mock('./local-record-reader', () => ({ recordFilesNewestFirst: async () => {
  if (state.scanGate) await state.scanGate;
  return [FILE];
} }));
vi.mock('./local-control', () => ({ getLogDir: () => '/history-sentinel', restartLocalRecording: async () => {}, syncLocalRecording: async () => {} }));
vi.mock('./local-salt', () => ({ localSaltSince: () => 0 }));
vi.mock('../services/log-settings', () => ({ getSettings: () => ({ retention: 'medium' }) }));
vi.mock('../services/log-service', () => ({ appLog: () => {} }));
vi.mock('./offline', () => ({ getOfflineDir: () => '/offline-sentinel', countOfflineItems: async () => 0, deleteOfflineData: async () => {}, pruneOfflineDir: async () => {}, OFFLINE_PRUNE_INTERVAL_MS: 60_000 }));
vi.mock('./lazy-chunks', () => {
  const exporters = (owner: string) => {
    const flush = async () => {
      const pending = state.queued.filter((q) => q.owner === owner);
      state.queued = state.queued.filter((q) => q.owner !== owner);
      pending.forEach((q) => q.send());
    };
    const exporter = () => ({
      export: (items: unknown, cb: (r: { code: number }) => void) => {
        const count = Array.isArray(items) ? items.filter((x) => x.eventName === 'clubhouse.audit.setting').length : 0;
        const send = () => {
          if (count && !state.fail) state.delivered.push({ owner, count });
          cb({ code: state.fail ? 1 : 0 });
        };
        if (count && state.hold) state.queued.push({ owner, send });
        else send();
      },
      shutdown: flush,
      forceFlush: flush,
      selectAggregationTemporality: () => 1,
    });
    return { spanExporter: exporter(), logExporter: exporter(), metricExporter: exporter() };
  };
  return {
    loadSdk: async () => { if (state.sdkGate) await state.sdkGate; return import('./sdk'); },
    loadOtlpDestination: async () => ({ createOtlpExporters: (config: { endpoint: string; headers?: Record<string, string> }) => exporters(`${config.endpoint}|${config.headers?.authorization ?? 'A'}`) }),
    loadAzureDestination: async () => ({ createAzureExporters: (config: { connectionString: string }) => exporters(config.connectionString) }),
  };
});

import * as bootstrap from './bootstrap';
import * as backfill from './backfill';
import * as control from './control';
import { getRuntime } from './facade';

const azureString = (key = 'a', region = 'westus2-1') => `InstrumentationKey=00000000-0000-4000-8000-${key.repeat(12)};IngestionEndpoint=https://${region}.in.applicationinsights.azure.com/`;
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r; }); return { promise, resolve }; };
const wait = (fn: () => boolean) => vi.waitFor(() => { expect(fn()).toBe(true); });
const total = () => state.delivered.reduce((n, x) => n + x.count, 0);
const stopped = (id: string) => backfill.getBackfillStatus(id)?.state !== 'running';
const resumePauses = () => { state.pauses.splice(0).forEach((resume) => resume()); };

async function setup(kind: 'otlp' | 'azure' = 'otlp'): Promise<void> {
  state.settings = {
    consentVersion: 1, sampleRate: 1, installId: '11111111-2222-4333-8444-555555555555', hashSalt: Buffer.alloc(32, 1).toString('base64'), hashSaltSince: 0,
    destinations: [{ id: kind, kind, enabled: true, level: 'standard', preset: 'all',
      confirmedHost: kind === 'otlp' ? 'a.example' : 'westus2-1.in.applicationinsights.azure.com',
      ...(kind === 'otlp' && { otlp: { endpoint: 'https://a.example', headerNames: ['authorization'], temporality: 'cumulative' } }),
    }],
  } as TelemetrySettings;
  state.secrets = { otlpHeaders: { authorization: 'A' }, connectionString: azureString() };
  expect(await bootstrap.enableTelemetry()).toBe(true);
  if (kind === 'azure') expect((await bootstrap.sendTestEvent(kind)).ok).toBe(true);
  backfill.noteDestinationEnabled(kind, kind, T0 + 10_000);
}
async function replace(kind: 'otlp' | 'azure', sameHost = false): Promise<void> {
  const result = kind === 'otlp'
    ? await control.saveOtlpConfig({ endpoint: sameHost ? 'https://a.example' : 'https://b.example', headers: [{ name: 'authorization', value: 'B' }] }, { host: sameHost ? 'a.example' : 'b.example' })
    : await control.saveAzureConnectionString(azureString('b', sameHost ? 'westus2-1' : 'eastus-1'), { host: sameHost ? 'westus2-1.in.applicationinsights.azure.com' : 'eastus-1.in.applicationinsights.azure.com' });
  expect(result.ok).toBe(true);
}
async function firstBatch(id: string): Promise<void> {
  expect(await backfill.startBackfill(id, 'all')).toEqual({ ok: true });
  await wait(() => total() === 256 && state.pauses.length === 1);
}

beforeEach(() => {
  state.delivered = []; state.queued = []; state.pauses = []; state.hold = false; state.fail = false;
  state.scanGate = undefined; state.readGate = undefined; state.sdkGate = undefined; state.secretGate = undefined;
  state.secretStarted = 0; state.beforeMetadata = undefined;
  backfill._resetBackfillForTests();
  backfill._setBackfillLimitsForTests({ pauseMs: 53 });
  const original = global.setTimeout;
  vi.spyOn(global, 'setTimeout').mockImplementation(((callback: () => void, ms?: number, ...args: unknown[]) => {
    if (ms === 53) { state.pauses.push(callback); return 0 as unknown as NodeJS.Timeout; }
    return original(callback, ms, ...args);
  }) as typeof setTimeout);
});
afterEach(async () => {
  state.beforeMetadata = undefined;
  for (const id of ['otlp', 'azure']) backfill.cancelBackfill(id);
  resumePauses();
  await bootstrap.disableTelemetry();
  await wait(() => ['otlp', 'azure'].every(stopped));
  vi.restoreAllMocks();
});

describe('telemetry history recipient binding', () => {
  it.each(['otlp', 'azure'] as const)('keeps a paused %s Send with its approved recipient', async (kind) => {
    await setup(kind);
    await firstBatch(kind);
    await replace(kind);
    resumePauses();
    await wait(() => stopped(kind) || total() > 256);
    expect(total()).toBe(256);
    expect(await backfill.getBackfillOffer(kind)).toBeNull();
    expect((await backfill.startBackfill(kind, 'all')).ok).toBe(false);
  });

  it.each(['otlp', 'azure'] as const)('requires another Send after same-host %s credential replacement', async (kind) => {
    await setup(kind); await firstBatch(kind); await replace(kind, true); resumePauses();
    await wait(() => stopped(kind) || total() > 256);
    expect(total()).toBe(256);
  });

  it('checks the captured recipient after batch preparation and immediately before dispatch', async () => {
    await setup();
    const original = bootstrap.replayToDestination;
    let replaced = false;
    vi.spyOn(bootstrap, 'replayToDestination').mockImplementation(async (...args: Parameters<typeof original>) => {
      if (!replaced) { replaced = true; await replace('otlp'); }
      return original(...args);
    });
    await backfill.startBackfill('otlp', 'all');
    await wait(() => stopped('otlp') || total() > 0);
    expect(total()).toBe(0);
  });

  it.each(['scanGate', 'readGate'] as const)('rejects replacement across the %s wait', async (gateName) => {
    await setup(); const gate = deferred(); state[gateName] = gate.promise;
    const start = backfill.startBackfill('otlp', 'all');
    await replace('otlp'); gate.resolve(); await start;
    await wait(() => stopped('otlp') || total() > 0);
    expect(total()).toBe(0);
  });

  it('does not transfer a Send across a startup wait', async () => {
    await setup();
    const gate = deferred(); state.sdkGate = gate.promise;
    const restart = bootstrap.restartTelemetry();
    await wait(() => getRuntime() === null);
    const start = backfill.startBackfill('otlp', 'all');
    gate.resolve(); await restart; await start;
    await wait(() => stopped('otlp') || total() > 0);
    expect(total()).toBe(0);
  });

  it('closes the binding before concurrent secret and settings writes can wait', async () => {
    await setup(); await firstBatch('otlp');
    const gate = deferred(); state.secretGate = gate.promise;
    const save = replace('otlp');
    await wait(() => state.secretStarted === 1);
    resumePauses();
    await wait(() => stopped('otlp') || total() > 256);
    gate.resolve(); await save;
    expect(total()).toBe(256);
  });

  it('requires a new Send after same-host configuration replacement', async () => {
    await setup(); await firstBatch('otlp');
    await control.setAdvanced({ otlpTemporality: 'delta' });
    resumePauses(); await wait(() => stopped('otlp') || total() > 256);
    expect(total()).toBe(256);
  });

  it('keeps an accepted queue and its flush on the original exporter', async () => {
    await setup(); state.hold = true;
    await backfill.startBackfill('otlp', 'all');
    await wait(() => state.queued.length === 1);
    await replace('otlp'); state.hold = false; resumePauses();
    await wait(() => stopped('otlp') || total() > 256);
    expect(state.delivered).toEqual([{ owner: 'https://a.example|A', count: 256 }]);
    await getRuntime()!.forceFlush(1000);
    expect(total()).toBe(256);
  });

  it('requires a fresh Send after disable and re-enable', async () => {
    await setup(); await firstBatch('otlp');
    await control.setEnabled('otlp', false);
    await control.setEnabled('otlp', true, { host: 'a.example' });
    resumePauses(); await wait(() => stopped('otlp') || total() > 256);
    expect(total()).toBe(256);
  });

  it('does not resume automatically after failure or process restart', async () => {
    await setup(); state.fail = true;
    await backfill.startBackfill('otlp', 'all'); await wait(() => stopped('otlp'));
    expect(total()).toBe(0); state.fail = false;
    await bootstrap.restartTelemetry();
    expect(total()).toBe(0);
    expect((await backfill.startBackfill('otlp', 'all')).ok).toBe(false);
    backfill._resetBackfillForTests();
    expect(await backfill.getBackfillOffer('otlp')).toBeNull();
  });

  it('resumes only by a matching Send after cancellation on stable A', async () => {
    await setup(); await firstBatch('otlp'); backfill.cancelBackfill('otlp'); resumePauses();
    await wait(() => stopped('otlp'));
    expect(await backfill.startBackfill('otlp', 'all')).toEqual({ ok: true });
    await wait(() => total() === 300); resumePauses(); await wait(() => stopped('otlp'));
    expect(state.delivered.map((d) => d.owner)).toEqual(['https://a.example|A', 'https://a.example|A']);
  });

  it('sends all history to stable A and refuses a retired runtime handle', async () => {
    await setup(); const runtime = getRuntime()!;
    await firstBatch('otlp'); resumePauses(); await wait(() => total() === 300); resumePauses();
    await wait(() => stopped('otlp'));
    await replace('otlp');
    expect((await runtime.replay!('otlp', lines())).ok).toBe(false);
    expect(total()).toBe(300);
  });
});

// Shared prerequisite: the Off path and history use one destination generation.
type DisabledTicket = { finish(stoppedAt?: number): Promise<void> };
function captureDisabled(): DisabledTicket | null {
  const api = backfill as unknown as { captureDestinationDisabled(id: string, stopped: { destination: TelemetrySettings['destinations'][number]; runtime: TelemetryRuntime | null }): DisabledTicket | null };
  return api.captureDestinationDisabled('otlp', { destination: state.settings.destinations[0], runtime: getRuntime() });
}
describe('telemetry history disabled ticket shared prerequisite', () => {
  it.each(['enable', 'replace'] as const)('skips a ticket superseded by %s at the queued metadata boundary', async (change) => {
    await setup(); const ticket = captureDisabled()!;
    const before = state.settings.destinations[0].backfilledThrough;
    state.beforeMetadata = () => {
      state.beforeMetadata = undefined;
      if (change === 'enable') backfill.noteDestinationEnabled('otlp', 'otlp', T0 + 20_000);
    };
    if (change === 'replace') await replace('otlp');
    await ticket.finish(T0 + 30_000);
    expect(state.settings.destinations[0].backfilledThrough).toBe(before);
  });

  it('finishes at most once and surfaces a persistence failure', async () => {
    await setup(); const ticket = captureDisabled()!;
    state.beforeMetadata = () => { throw new Error('sentinel write failed'); };
    await expect(ticket.finish(T0 + 20_000)).rejects.toThrow('sentinel write failed');
    state.beforeMetadata = undefined;
    await ticket.finish(T0 + 30_000);
    expect(state.settings.destinations[0].backfilledThrough).toBeUndefined();
  });

  it('aborts the captured run synchronously before another batch dispatches', async () => {
    await setup(); await firstBatch('otlp'); const ticket = captureDisabled()!;
    resumePauses(); await wait(() => stopped('otlp') || total() > 256);
    expect(total()).toBe(256); await ticket.finish(T0 + 20_000);
  });

  it('requires a logical stop even without a running record', async () => {
    await setup(); expect(captureDisabled()).not.toBeNull();
    state.settings.destinations[0].enabled = false;
    expect(captureDisabled()).toBeNull();
  });
});
