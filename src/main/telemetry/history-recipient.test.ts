import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TelemetrySettings } from './settings';
import type { TelemetrySecrets } from './secret-store';
import type { TelemetryRuntime } from './types';
import type { SettingsCommitPrecondition } from '../services/settings-store';

const state = vi.hoisted(() => ({
  settings: {} as TelemetrySettings,
  persisted: {} as TelemetrySettings,
  settingsQueue: Promise.resolve() as Promise<unknown>,
  metadataGate: undefined as Promise<void> | undefined,
  metadataWaiting: false,
  metadataPhases: [] as string[],
  secrets: {} as TelemetrySecrets,
  delivered: [] as Array<{ owner: string; count: number }>,
  queued: [] as Array<{ owner: string; send(): void }>,
  hold: false,
  fail: false,
  pauses: [] as Array<() => void>,
  scanGate: undefined as Promise<void> | undefined,
  readGate: undefined as Promise<void> | undefined,
  sdkGate: undefined as Promise<void> | undefined,
  sdkStarted: 0,
  secretGate: undefined as Promise<void> | undefined,
  secretStarted: 0,
  beforeMetadata: undefined as (() => void) | undefined,
  beforeRename: undefined as (() => void) | undefined,
}));
const SECRET_FILE = vi.hoisted(() => '/secret-sentinel/telemetry-secret.bin');
const T0 = Date.parse('2026-11-08T10:00:00.000Z');
const FILE = '/history-sentinel/telemetry-2026-11-08T10-00-00.000.jsonl';
const lines = () => [
  JSON.stringify({ t: 'session', v: 4, ts: new Date(T0).toISOString(), scope: 'clubhouse', temporality: 'delta' }),
  ...Array.from({ length: 300 }, (_, i) => JSON.stringify({
    t: 'event', ts: new Date(T0 + i + 1).toISOString(), name: 'clubhouse.audit.setting', severity: 'info', attrs: {}, exportPolicy: 'exportable',
  })),
];

vi.mock('./settings', async (original) => ({
  ...await original<typeof import('./settings')>(),
  getTelemetrySettings: () => state.settings,
  // Model the store's serialized updater, provisional cache, queued write and
  // pre-rename fence, including rollback of a rejected provisional candidate.
  updateTelemetrySettings: (fn: (s: TelemetrySettings) => TelemetrySettings, precondition?: SettingsCommitPrecondition) => {
    const update = state.settingsQueue.catch(() => {}).then(async () => {
      if (precondition) { await precondition.prepare(); precondition.check(); state.metadataPhases.push('updater'); }
      state.beforeMetadata?.();
      const previous = state.settings;
      const candidate = structuredClone(fn(previous));
      precondition?.check();
      state.settings = candidate;
      try {
        if (precondition) { await precondition.prepare(); precondition.check(); state.metadataPhases.push('write'); }
        if (state.metadataGate) { state.metadataWaiting = true; await state.metadataGate; }
        state.beforeRename?.();
        if (precondition) { await precondition.prepare(); state.metadataPhases.push('rename'); precondition.check(); }
        state.persisted = structuredClone(candidate);
        return structuredClone(candidate);
      } catch (err) {
        if (precondition && state.settings === candidate) state.settings = previous;
        throw err;
      }
    });
    state.settingsQueue = update;
    return update;
  },
  migrateLegacySecrets: async () => true,
  recordExportOptIn: async () => {},
}));
vi.mock('./secret-store', () => ({
  getSecretPath: () => SECRET_FILE,
  readSecrets: async () => state.secrets,
  getSecureStorageState: async () => 'available',
  updateSecrets: async (fn: (s: TelemetrySecrets) => TelemetrySecrets) => {
    state.secretStarted++;
    if (state.secretGate) await state.secretGate;
    state.secrets = fn(state.secrets);
    return state.secrets;
  },
}));
vi.mock('fs', async (original) => {
  const actual = await original<typeof import('fs')>();
  return { ...actual, existsSync: (file: Parameters<typeof actual.existsSync>[0]) => file === SECRET_FILE
    ? !!state.secrets.connectionString || Object.keys(state.secrets.otlpHeaders ?? {}).length > 0
    : actual.existsSync(file) };
});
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
vi.mock('./local-salt', () => ({
  localSaltSince: () => 0,
  adoptIdentity: async (save: (identity: { installId: string; hashSalt: string }, since: number) => Promise<void>) => {
    const identity = { installId: '22222222-3333-4444-8555-666666666666', hashSalt: Buffer.alloc(32, 1).toString('base64') };
    await save(identity, 0);
    return identity;
  },
}));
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
    loadSdk: async () => { state.sdkStarted++; if (state.sdkGate) await state.sdkGate; return import('./sdk'); },
    loadOtlpDestination: async () => ({ createOtlpExporters: (config: { endpoint: string; headers?: Record<string, string> }) => exporters(`${config.endpoint}|${config.headers?.authorization ?? 'A'}`) }),
    loadAzureDestination: async () => ({ createAzureExporters: (config: { connectionString: string }) => exporters(config.connectionString) }),
  };
});

import * as bootstrap from './bootstrap';
import * as backfill from './backfill';
import * as control from './control';
import { getRuntime } from './facade';
import { updateTelemetrySettings } from './settings';

const azureString = (key = 'a', region = 'westus2-1') => `InstrumentationKey=00000000-0000-4000-8000-${key.repeat(12)};IngestionEndpoint=https://${region}.in.applicationinsights.azure.com/`;
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r; }); return { promise, resolve }; };
const wait = (fn: () => boolean) => vi.waitFor(() => { expect(fn()).toBe(true); });
const total = () => state.delivered.reduce((n, x) => n + x.count, 0);
const stopped = (id: string) => backfill.getBackfillStatus(id)?.state !== 'running';
const resumePauses = () => { state.pauses.splice(0).forEach((resume) => resume()); };

async function setup(kind: 'otlp' | 'azure' = 'otlp', options: { identity?: boolean; enableInControl?: boolean; confirmedHost?: boolean; bothOwnDestinations?: boolean } = {}): Promise<void> {
  state.settings = {
    consentVersion: 1, sampleRate: 1, installId: '11111111-2222-4333-8444-555555555555', hashSalt: Buffer.alloc(32, 1).toString('base64'), hashSaltSince: 0,
    destinations: [{ id: kind, kind, enabled: !options.enableInControl, level: 'standard', preset: 'all',
      confirmedHost: options.confirmedHost === false ? undefined : kind === 'otlp' ? 'a.example' : 'westus2-1.in.applicationinsights.azure.com',
      ...(kind === 'otlp' && { otlp: { endpoint: 'https://a.example', headerNames: ['authorization'], temporality: 'cumulative' } }),
    }],
  } as TelemetrySettings;
  if (options.bothOwnDestinations) {
    state.settings.destinations.push(kind === 'otlp'
      ? { id: 'azure', kind: 'azure', enabled: true, level: 'standard', preset: 'all', confirmedHost: 'westus2-1.in.applicationinsights.azure.com' }
      : { id: 'otlp', kind: 'otlp', enabled: true, level: 'standard', preset: 'all', confirmedHost: 'a.example', otlp: { endpoint: 'https://a.example', headerNames: ['authorization'], temporality: 'cumulative' } });
  }
  if (options.identity === false) {
    delete state.settings.installId; delete state.settings.hashSalt; delete state.settings.hashSaltSince;
  }
  state.persisted = structuredClone(state.settings);
  state.secrets = { otlpHeaders: { authorization: 'A' }, connectionString: azureString() };
  if (options.enableInControl) {
    expect((await control.setEnabled(kind, true, { consent: true, host: kind === 'otlp' ? 'a.example' : 'westus2-1.in.applicationinsights.azure.com' })).ok).toBe(true);
  } else expect(await bootstrap.enableTelemetry()).toBe(true);
  if (kind === 'azure') expect((await bootstrap.sendTestEvent(kind)).ok).toBe(true);
  if (!options.enableInControl) backfill.noteDestinationEnabled(kind, kind, T0 + 10_000);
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
  state.secretStarted = 0; state.sdkStarted = 0; state.beforeMetadata = undefined; state.beforeRename = undefined;
  state.settingsQueue = Promise.resolve(); state.metadataGate = undefined; state.metadataWaiting = false; state.metadataPhases = [];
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
  state.beforeRename = undefined;
  for (const id of ['otlp', 'azure']) backfill.cancelBackfill(id);
  resumePauses();
  await bootstrap.disableTelemetry();
  await wait(() => ['otlp', 'azure'].every(stopped));
  await state.settingsQueue.catch(() => {});
  vi.restoreAllMocks();
});

describe('telemetry history recipient binding', () => {
  it.each(['restart', 'filter', 'advanced'] as const)('refuses Start for an unstarted offer after a %s restart', async (change) => {
    await setup('otlp', { enableInControl: true });
    expect(await backfill.getBackfillOffer('otlp')).not.toBeNull();
    const runtime = getRuntime();
    if (change === 'restart') expect(await bootstrap.restartTelemetry()).toBe(true);
    else if (change === 'filter') expect((await control.setFilter('otlp', 'standard', 'all')).ok).toBe(true);
    else expect((await control.setAdvanced({ otlpTemporality: 'delta' })).ok).toBe(true);
    expect(getRuntime()).not.toBe(runtime);
    expect(await backfill.startBackfill('otlp', 'all')).toEqual({ ok: false, reason: 'no_offer' });
    expect(await backfill.getBackfillOffer('otlp')).toBeNull();
    expect(total()).toBe(0);
  });

  it('hides an unstarted offer when its runtime is retired', async () => {
    await setup('otlp', { enableInControl: true });
    expect(await backfill.getBackfillOffer('otlp')).not.toBeNull();
    expect(await bootstrap.restartTelemetry()).toBe(true);
    expect(await backfill.getBackfillOffer('otlp')).toBeNull();
    expect(backfill.getBackfillStatus('otlp')).toBeNull();
    expect(total()).toBe(0);
  });

  it('sends existing local history on first enable after adopting the local identity', async () => {
    await setup('otlp', { identity: false, enableInControl: true });
    expect(state.settings).toMatchObject({ installId: '22222222-3333-4444-8555-666666666666', hashSalt: Buffer.alloc(32, 1).toString('base64'), hashSaltSince: 0 });
    expect(await backfill.getBackfillOffer('otlp')).not.toBeNull();
    await firstBatch('otlp'); resumePauses(); await wait(() => total() === 300); resumePauses();
    await wait(() => stopped('otlp'));
    expect(state.delivered.every((d) => d.owner === 'https://a.example|A')).toBe(true);
  });

  it('acknowledges startup-owned host confirmation without changing the captured destination', async () => {
    await setup('otlp', { identity: false, confirmedHost: false });
    expect(state.settings.destinations[0].confirmedHost).toBe('a.example');
    await firstBatch('otlp');
    expect(total()).toBe(256);
  });

  it('refuses raw replay synchronously while shutdown awaits its flush', async () => {
    await setup();
    const runtime = getRuntime()!;
    const gate = deferred(); let flushing = false;
    vi.spyOn(runtime, 'forceFlush').mockImplementation(async () => { flushing = true; await gate.promise; });
    const shutdown = bootstrap.disableTelemetry();
    try {
      await wait(() => flushing);
      expect((await runtime.replay!('otlp', lines())).ok).toBe(false);
      expect(total()).toBe(0);
    } finally { gate.resolve(); await shutdown; }
  });

  it.each(['secret', 'settings'] as const)('refuses a runtime constructed across a %s change', async (change) => {
    await setup(); await bootstrap.disableTelemetry();
    backfill.dismissBackfill('otlp');
    const gate = deferred(); state.sdkGate = gate.promise;
    const starting = bootstrap.enableTelemetry();
    try {
      await wait(() => state.sdkStarted === 2);
      if (change === 'secret') await replace('otlp', true);
      else await updateTelemetrySettings((s) => ({ ...s, destinations: s.destinations.map((d) => ({
        ...d, otlp: { ...d.otlp!, temporality: 'delta' },
      })) }));
    } finally { gate.resolve(); await starting; }
    backfill.noteDestinationEnabled('otlp', 'otlp', T0 + 10_000);
    expect(await backfill.getBackfillOffer('otlp')).toBeNull();
    expect((await backfill.startBackfill('otlp', 'all')).ok).toBe(false);
    expect(total()).toBe(0);
  });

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
function captureDisabled(destinationId = 'otlp'): DisabledTicket | null {
  const api = backfill as unknown as { captureDestinationDisabled(id: string, stopped: { destination: TelemetrySettings['destinations'][number]; runtime: TelemetryRuntime | null }): DisabledTicket | null };
  return api.captureDestinationDisabled(destinationId, { destination: state.settings.destinations.find((d) => d.id === destinationId)!, runtime: getRuntime() });
}
async function stopTargetInSharedRuntime(destinationId: string): Promise<void> {
  // Match the captured Off ticket's ordering while the shared runtime settles.
  await updateTelemetrySettings((s) => ({ ...s, destinations: s.destinations.map((d) => d.id === destinationId ? { ...d, enabled: false } : d) }));
  if (state.settings.destinations.some((d) => d.enabled)) {
    expect(await bootstrap.restartTelemetry({ clearOffline: destinationId === 'azure' })).toBe(true);
  } else await bootstrap.disableTelemetry();
}
describe('telemetry history disabled ticket shared prerequisite', () => {
  it.each(['otlp', 'azure'] as const)('preserves %s metadata when a newer Enable is waiting for startup', async (destinationId) => {
    await setup(destinationId, { bothOwnDestinations: true });
    const prior = { backfilledThrough: T0 + 50, backfillProgress: { log: { t: T0 + 100, n: 1 } } };
    await updateTelemetrySettings((s) => ({ ...s, destinations: s.destinations.map((d) => d.id === destinationId ? { ...d, ...prior } : d) }));
    const ticket = captureDisabled(destinationId)!;
    await stopTargetInSharedRuntime(destinationId);
    const generation = bootstrap.destinationGeneration(destinationId);
    const gate = deferred(); state.sdkGate = gate.promise;
    const enabling = control.setEnabled(destinationId, true, { host: destinationId === 'otlp' ? 'a.example' : 'westus2-1.in.applicationinsights.azure.com' });
    try {
      await wait(() => state.sdkStarted === 3 && getRuntime() === null && state.settings.destinations.find((d) => d.id === destinationId)?.enabled === true);
      await ticket.finish(T0 + 20_000);
      expect(state.settings.destinations.find((d) => d.id === destinationId)).toMatchObject(prior);
      expect(state.persisted.destinations.find((d) => d.id === destinationId)).toMatchObject(prior);
      expect(bootstrap.destinationGeneration(destinationId)).not.toBe(generation);
    } finally { gate.resolve(); await enabling; }
    expect((await enabling).ok).toBe(true);
    expect(await backfill.getBackfillOffer(destinationId)).not.toBeNull();
  });

  it('does not create an offer for a runtime superseded during Enable startup', async () => {
    await setup('otlp', { bothOwnDestinations: true });
    captureDisabled(); await stopTargetInSharedRuntime('otlp');
    const gate = deferred(); state.sdkGate = gate.promise;
    const enabling = control.setEnabled('otlp', true, { host: 'a.example' });
    try {
      await wait(() => state.sdkStarted === 3 && getRuntime() === null && state.settings.destinations[0].enabled);
      await replace('otlp', true);
    } finally { gate.resolve(); await enabling; }
    expect(await backfill.getBackfillOffer('otlp')).toBeNull();
    expect((await backfill.startBackfill('otlp', 'all')).ok).toBe(false);
  });

  it('requires the captured destination to remain Off even without a generation change', async () => {
    await setup('otlp', { bothOwnDestinations: true });
    const ticket = captureDisabled()!;
    await stopTargetInSharedRuntime('otlp');
    await updateTelemetrySettings((s) => ({ ...s, destinations: s.destinations.map((d) => d.id === 'otlp' ? { ...d, enabled: true } : d) }));
    await ticket.finish(T0 + 20_000);
    expect(state.settings.destinations[0].backfilledThrough).toBeUndefined();
    expect(state.persisted.destinations[0].backfilledThrough).toBeUndefined();
  });

  it.each(['otlp', 'azure'] as const)('settles %s Off while the other destination keeps exporting', async (destinationId) => {
    await setup(destinationId, { bothOwnDestinations: true });
    await updateTelemetrySettings((s) => ({ ...s, destinations: s.destinations.map((d) => d.id === destinationId ? {
      ...d, backfilledThrough: T0 + 50, backfillProgress: { log: { t: T0 + 100, n: 1 } },
    } : d) }));
    const runtime = getRuntime();
    const ticket = captureDisabled(destinationId)!;
    expect(ticket).not.toBeNull();
    await stopTargetInSharedRuntime(destinationId);
    const remaining = destinationId === 'otlp' ? 'azure' : 'otlp';
    expect(getRuntime()).not.toBe(runtime);
    expect(bootstrap.getActiveDestinations().map((d) => d.id)).toEqual([remaining]);
    expect((await bootstrap.sendTestEvent(remaining)).ok).toBe(true);

    await ticket.finish(T0 + 20_000);
    expect(state.persisted.destinations.find((d) => d.id === destinationId)).toMatchObject({ enabled: false, backfilledThrough: T0 + 20_000 });
    expect(state.persisted.destinations.find((d) => d.id === destinationId)!.backfillProgress).toBeUndefined();
    expect((await bootstrap.sendTestEvent(remaining)).ok).toBe(true);

    expect((await control.setEnabled(destinationId, true, { host: destinationId === 'otlp' ? 'a.example' : 'westus2-1.in.applicationinsights.azure.com' })).ok).toBe(true);
    expect(await backfill.getBackfillOffer(destinationId)).toBeNull();
  });

  it('leaves a newer target Send untouched after the shared runtime restarts', async () => {
    await setup('otlp', { bothOwnDestinations: true });
    const ticket = captureDisabled()!;
    await stopTargetInSharedRuntime('otlp');
    expect((await control.setEnabled('otlp', true, { host: 'a.example' })).ok).toBe(true);
    await firstBatch('otlp');
    const progress = structuredClone(state.settings.destinations[0].backfillProgress);
    await ticket.finish(T0 + 20_000);
    expect(backfill.getBackfillStatus('otlp')?.state).toBe('running');
    expect(state.persisted.destinations[0].backfillProgress).toEqual(progress);
    expect(state.persisted.destinations[0].backfilledThrough).toBeUndefined();
    resumePauses(); await wait(() => total() === 300); resumePauses();
    await wait(() => stopped('otlp'));
  });

  it('skips a newer target exporter even before another history run starts', async () => {
    await setup('otlp', { bothOwnDestinations: true });
    const ticket = captureDisabled()!;
    expect(await bootstrap.restartTelemetry()).toBe(true);
    expect(bootstrap.getActiveDestinations().some((d) => d.id === 'otlp')).toBe(true);
    await ticket.finish(T0 + 20_000);
    expect(state.persisted.destinations[0].backfilledThrough).toBeUndefined();
  });

  it('rechecks a ticket after an earlier queued metadata write completes', async () => {
    await setup(); const ticket = captureDisabled()!;
    await stopTargetInSharedRuntime('otlp');
    const gate = deferred(); state.metadataGate = gate.promise;
    const earlier = updateTelemetrySettings((s) => ({ ...s, lastVersion: 'sentinel' }));
    await wait(() => state.metadataWaiting);
    const finishing = ticket.finish(T0 + 20_000);
    bootstrap.invalidateDestination('otlp');
    state.metadataGate = undefined; gate.resolve();
    await earlier; await finishing;
    expect(state.persisted.destinations[0].backfilledThrough).toBeUndefined();
    expect(state.settings.destinations[0].backfilledThrough).toBeUndefined();
  });

  it('rolls back superseded ticket metadata at the pre-rename fence', async () => {
    await setup(); const ticket = captureDisabled()!;
    await stopTargetInSharedRuntime('otlp');
    state.beforeRename = () => {
      state.beforeRename = undefined;
      bootstrap.invalidateDestination('otlp');
    };
    await ticket.finish(T0 + 20_000);
    expect(state.metadataPhases).toEqual(['updater', 'write', 'rename']);
    expect(state.persisted.destinations[0].backfilledThrough).toBeUndefined();
    expect(state.settings.destinations[0].backfilledThrough).toBeUndefined();
  });

  it.each(['enable', 'replace'] as const)('skips a ticket superseded by %s at the queued metadata boundary', async (change) => {
    await setup(); const ticket = captureDisabled()!;
    await stopTargetInSharedRuntime('otlp');
    const before = state.settings.destinations[0].backfilledThrough;
    state.beforeMetadata = () => {
      state.beforeMetadata = undefined;
      if (change === 'enable') bootstrap.invalidateDestination('otlp');
    };
    if (change === 'replace') await replace('otlp');
    await ticket.finish(T0 + 30_000);
    expect(state.settings.destinations[0].backfilledThrough).toBe(before);
  });

  it('finishes at most once and surfaces a persistence failure', async () => {
    await setup(); const ticket = captureDisabled()!;
    await stopTargetInSharedRuntime('otlp');
    state.beforeMetadata = () => { throw new Error('sentinel write failed'); };
    await expect(ticket.finish(T0 + 20_000)).rejects.toThrow('sentinel write failed');
    state.beforeMetadata = undefined;
    await ticket.finish(T0 + 30_000);
    expect(state.settings.destinations[0].backfilledThrough).toBeUndefined();
  });

  it('aborts the captured run synchronously before another batch dispatches', async () => {
    await setup(); await firstBatch('otlp'); const ticket = captureDisabled()!;
    resumePauses(); await wait(() => stopped('otlp'));
    expect(total()).toBe(256);
    await stopTargetInSharedRuntime('otlp');
    await ticket.finish(T0 + 20_000);
  });

  it('requires a logical stop even without a running record', async () => {
    await setup(); expect(captureDisabled()).not.toBeNull();
    state.settings.destinations[0].enabled = false;
    expect(captureDisabled()).toBeNull();
  });
});
