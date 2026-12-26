import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from 'electron';
import { ATTR } from '../../shared/telemetry/attributes';
import { TELEMETRY_CONSENT_VERSION } from '../../shared/telemetry/settings-types';
import { deferred } from '../services/timing';
import { passThroughSink } from './__test-utils__/producing-runtime';
import {
  currentExportTargetMatches, disableTelemetry, enableTelemetry, getActiveDestinations, getDestinationStartError,
  getLastStartError, initTelemetry, isRunning, restartTelemetry, sendTestEvent, whenStarted, whenStartupWritesSettled,
} from './bootstrap';
import { isPending, setLocalSink, tel } from './facade';
import { createIdentity } from './ids';
import { withBoundTelemetryOperation, withTelemetryMutation } from './mutation-lock';
import type { SdkOptions } from './sdk';
import type { TelemetrySettings } from './settings';

// Keep the real consent, destination resolution, facade and mutation lock.
// Replace persistence, Electron services and the lazy network boundary.
const deps = vi.hoisted(() => ({
  settings: vi.fn<() => TelemetrySettings>(),
  update: vi.fn(), migrate: vi.fn(), graduation: vi.fn(), preserve: vi.fn(),
  local: vi.fn(), restart: vi.fn(), deleteSalt: vi.fn(), deleteQueue: vi.fn(), prune: vi.fn(),
  readSecrets: vi.fn(), log: vi.fn(), loadSdk: vi.fn(), otlp: vi.fn(), azure: vi.fn(),
}));
vi.mock('./settings', async (original) => ({
  ...await original<typeof import('./settings')>(),
  getTelemetrySettings: deps.settings, updateTelemetrySettings: deps.update,
  applyExportGraduation: deps.graduation, preserveSuspendedFlagFile: deps.preserve,
  migrateLegacySecrets: deps.migrate, saveDeveloperRuleMigration: vi.fn(), takeDeveloperRuleSwitchedOff: vi.fn(),
}));
vi.mock('./secret-store', () => ({ readSecrets: deps.readSecrets }));
vi.mock('./local-control', () => ({ syncLocalRecording: deps.local, restartLocalRecording: deps.restart }));
vi.mock('./local-salt', () => ({ deleteLocalSalt: deps.deleteSalt }));
vi.mock('../services/log-service', () => ({ appLog: deps.log }));
vi.mock('./offline', () => ({
  getOfflineDir: () => 'queue', deleteOfflineData: deps.deleteQueue,
  pruneOfflineDir: deps.prune, OFFLINE_PRUNE_INTERVAL_MS: 900_000,
}));
vi.mock('./lazy-chunks', () => ({
  loadSdk: deps.loadSdk,
  loadOtlpDestination: async () => ({ createOtlpExporters: deps.otlp }),
  loadAzureDestination: async () => ({ createAzureExporters: deps.azure }),
}));

const secrets = {
  otlpHeaders: { Authorization: 'private-token' },
  connectionString: 'InstrumentationKey=00000000-0000-0000-0000-000000000001;IngestionEndpoint=https://west.applicationinsights.azure.com',
};
const azure = {
  kind: 'azure', id: 'azure', confirmedHost: 'west.applicationinsights.azure.com',
  enabled: true, level: 'detailed', preset: 'all',
} as const;
let settings: TelemetrySettings;
const runtime = {
  level: 'standard', event: vi.fn(), flow: vi.fn(), recentExports: vi.fn(),
  forceFlush: vi.fn(), shutdown: vi.fn(),
};
const startSdk = vi.fn((_options: SdkOptions) => runtime);

beforeEach(() => {
  settings = {
    ...createIdentity(), hashSaltSince: 123, consentVersion: TELEMETRY_CONSENT_VERSION, sampleRate: 0.25,
    destinations: [{
      id: 'otlp', kind: 'otlp', enabled: true, level: 'standard', preset: 'all', confirmedHost: 'collector.test',
      otlp: { endpoint: 'https://collector.test', headerNames: ['Authorization'], temporality: 'delta' },
    }],
  };
  runtime.recentExports.mockReturnValue([]);
  deps.settings.mockImplementation(() => settings);
  deps.update.mockImplementation(async (change, precondition) => {
    precondition?.check();
    settings = change(settings);
    return settings;
  });
  deps.readSecrets.mockResolvedValue(secrets);
  deps.migrate.mockResolvedValue(true);
  deps.deleteQueue.mockResolvedValue(undefined);
  deps.prune.mockResolvedValue(undefined);
  deps.loadSdk.mockResolvedValue({ startSdk });
  deps.otlp.mockReturnValue({ spanExporter: {}, metricExporter: {}, logExporter: {} });
  deps.azure.mockReturnValue({});
  setLocalSink(passThroughSink());
});

afterEach(async () => {
  await whenStartupWritesSettled();
  await disableTelemetry();
  setLocalSink(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('telemetry bootstrap', () => {
  it('keeps recording local without consent and never opens secrets or loads the SDK', async () => {
    settings.consentVersion = 0;
    initTelemetry();
    expect(deps.local).toHaveBeenCalledOnce();
    expect(isPending()).toBe(false);
    expect(await whenStarted()).toBe(false);
    expect(deps.readSecrets).not.toHaveBeenCalled();
    expect(deps.loadSdk).not.toHaveBeenCalled();
  });

  it('buffers synchronously, shares a startup and exports to the confirmed destination', async () => {
    initTelemetry();
    expect(isPending()).toBe(true);
    tel.event('clubhouse.telemetry.test');
    expect(await Promise.all([whenStarted(), enableTelemetry()])).toEqual([true, true]);
    expect(startSdk).toHaveBeenCalledOnce();
    expect(startSdk).toHaveBeenCalledWith(expect.objectContaining({
      sampleRate: 0.25, hashSalt: Buffer.from(settings.hashSalt!, 'base64'), level: 'standard',
      destinations: [expect.objectContaining({ id: 'otlp', filter: { level: 'standard', preset: 'all' } })],
    }));
    expect(isPending()).toBe(false);
    expect(getActiveDestinations()).toEqual([{ id: 'otlp', kind: 'otlp' }]);
    expect(runtime.event.mock.calls.map(([name]) => name)).toEqual(['clubhouse.telemetry.test', 'clubhouse.telemetry.enabled']);
  });

  it('refuses host changes before constructing an exporter', async () => {
    settings.destinations[0].confirmedHost = 'old.test';
    expect(await enableTelemetry()).toBe(false);
    expect(getDestinationStartError('otlp')).toMatch(/host changed/);
    expect(getLastStartError()).toBe(getDestinationStartError('otlp'));
    expect(deps.otlp).not.toHaveBeenCalled();
    expect(isPending()).toBe(false);
  });

  it('requires an enabled destination even with consent and respects suspended exports', async () => {
    settings.destinations[0].enabled = false;
    expect(await enableTelemetry()).toBe(false);
    settings.destinations[0].enabled = true;
    settings.exportSuspended = 'flag_unreadable';
    deps.preserve.mockImplementation(() => { throw Object.assign(new Error('private contents'), { code: 'EIO' }); });
    initTelemetry();
    expect(await whenStarted()).toBe(false);
    expect(deps.readSecrets).not.toHaveBeenCalled();
    expect(JSON.stringify(deps.log.mock.calls)).not.toContain('private contents');
    expect(deps.log).toHaveBeenCalledWith('core:telemetry', 'warn', expect.any(String), { meta: { code: 'EIO' } });
  });

  it('discards the queue on opt-out and waits for readiness to migrate legacy plaintext anyway', async () => {
    settings.consentVersion = 0;
    settings.legacyDestination = { kind: 'otlp', headers: secrets.otlpHeaders };
    const ready = deferred();
    vi.spyOn(app, 'whenReady').mockReturnValue(ready.promise);
    deps.graduation.mockReturnValue({ outcome: 'opted_out', saved: Promise.resolve(settings) });
    initTelemetry();
    // Release the pending write before any assertion can interrupt cleanup.
    ready.resolve();
    expect(deps.deleteQueue).toHaveBeenCalledOnce();
    expect(deps.migrate).not.toHaveBeenCalled();
    await whenStartupWritesSettled();
    expect(deps.migrate).toHaveBeenCalledOnce();
    expect(deps.loadSdk).not.toHaveBeenCalled();
  });

  it('waits for Electron before touching credentials and adopts a lone legacy host', async () => {
    vi.useFakeTimers();
    const ready = deferred();
    vi.spyOn(app, 'whenReady').mockReturnValue(ready.promise);
    delete settings.destinations[0].confirmedHost;
    settings.sampleRate = -1;
    const started = enableTelemetry();
    await vi.advanceTimersByTimeAsync(0);
    ready.resolve();
    expect(deps.migrate).not.toHaveBeenCalled();
    expect(deps.readSecrets).not.toHaveBeenCalled();
    expect(await started).toBe(true);
    expect(settings.destinations[0].confirmedHost).toBe('collector.test');
    expect(deps.update).toHaveBeenCalledBefore(startSdk);
    const options = startSdk.mock.calls[0][0];
    expect(options.sampleRate).toBe(1);
    expect(options.scrub('at https://private.test/path')).not.toContain('private.test');
  });

  it('refuses ambiguous host adoption and isolates a failed destination from successful peers', async () => {
    settings.destinations.push(azure);
    delete settings.destinations[0].confirmedHost;
    expect(await enableTelemetry()).toBe(true);
    expect(deps.otlp).not.toHaveBeenCalled();
    expect(deps.update).not.toHaveBeenCalled();
    expect(getActiveDestinations()).toEqual([{ id: 'azure', kind: 'azure' }]);
    settings.destinations[0].confirmedHost = 'collector.test';
    deps.azure.mockRejectedValueOnce(new Error('offline'));
    expect(await restartTelemetry()).toBe(true);
    expect(getDestinationStartError('azure')).toMatch(/failed to start/);
    expect(getDestinationStartError('otlp')).toBeUndefined();
    expect(getActiveDestinations()).toEqual([{ id: 'otlp', kind: 'otlp' }]);
    expect(startSdk.mock.calls[1][0].level).toBe('standard');
  });

  it('rejects an insecure endpoint without persisting its host', async () => {
    delete settings.destinations[0].confirmedHost;
    settings.destinations[0].otlp!.endpoint = 'http://collector.test';
    expect(await enableTelemetry()).toBe(false);
    expect(getLastStartError()).toMatch(/HTTPS/);
    expect(deps.update).not.toHaveBeenCalled();
    expect(deps.otlp).not.toHaveBeenCalled();
  });

  it('drops a failed startup buffer, hides bound failure details and can retry', async () => {
    deps.loadSdk.mockRejectedValueOnce(new Error('private-token'));
    expect(await withTelemetryMutation('dispatcher', token => withBoundTelemetryOperation({
      token, settings, secrets, check: vi.fn(), finished: false, accepted: false,
    }, enableTelemetry))).toBe(false);
    expect(getLastStartError()).toMatch(/failed to start/);
    expect(isPending()).toBe(false);
    expect(JSON.stringify(deps.log.mock.calls)).not.toContain('private-token');
    expect(await enableTelemetry()).toBe(true);
    expect(getLastStartError()).toBeUndefined();
  });

  it('guards live and rolled-back exports and redacts SDK diagnostic payloads', async () => {
    const dispatch = vi.fn();
    const exporter = { export: dispatch };
    deps.otlp.mockReturnValue({ spanExporter: exporter, logExporter: exporter, metricExporter: exporter });
    const callback = vi.fn();
    await withTelemetryMutation('dispatcher', async token => {
      const check = vi.fn();
      await withBoundTelemetryOperation({ token, settings, secrets, check, finished: false, accepted: false }, async () => {
        expect(await enableTelemetry()).toBe(true);
        const options = startSdk.mock.calls[0][0];
        options.diagLog!('warn', 'private-token');
        options.exportLog!('warn', 'private-token', { value: 'private-token' });
        const spans = options.destinations![0].exporters.spanExporter;
        spans.export([], callback);
        expect(dispatch).toHaveBeenCalledOnce();
        check.mockImplementation(() => { throw new Error('revoked'); });
        spans.export([], callback);
        expect(callback).toHaveBeenCalledWith({ code: 1, error: expect.any(Error) });
        expect(dispatch).toHaveBeenCalledOnce();
      });
    });
    startSdk.mock.calls[0][0].destinations![0].exporters.logExporter.export([], callback);
    expect(callback).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(deps.readSecrets).not.toHaveBeenCalled();
    expect(JSON.stringify(deps.log.mock.calls)).not.toContain('private-token');
  });

  it('rejects changed filters and credentials as evidence for a destination test', async () => {
    await enableTelemetry();
    expect(currentExportTargetMatches('otlp', settings, secrets)).toBe(true);
    expect(currentExportTargetMatches('otlp', settings, { otlpHeaders: { Authorization: 'changed' } })).toBe(false);
    settings.destinations[0].preset = 'user_activity';
    expect(currentExportTargetMatches('otlp', settings, secrets)).toBe(false);
    const result = await withTelemetryMutation('dispatcher', token => withBoundTelemetryOperation({
      token, settings, secrets, check: vi.fn(), finished: false, accepted: false,
    }, () => sendTestEvent('otlp')));
    expect(result).toEqual({ ok: false, reason: 'not_enabled' });
    expect(runtime.forceFlush).not.toHaveBeenCalled();
  });

  it('expires the Feedback hold at two minutes and never holds after explicit opt-out', async () => {
    vi.useFakeTimers();
    settings.destinations = [{
      id: 'framebriar', kind: 'framebriar', level: 'standard', enabled: false, preset: 'all',
      confirmedHost: 'feedback.test', framebriar: { userOff: false },
    }];
    initTelemetry();
    await vi.advanceTimersByTimeAsync(119_999);
    expect(isPending()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(isPending()).toBe(false);
    settings.destinations[0].framebriar!.userOff = true;
    initTelemetry();
    expect(isPending()).toBe(false);
  });

  it('never replays startup signals held for Feedback into a newly enabled OTLP exporter', async () => {
    vi.useFakeTimers();
    settings.destinations[0].enabled = false;
    settings.destinations.push({
      id: 'framebriar', kind: 'framebriar', level: 'standard', enabled: false, preset: 'all',
      confirmedHost: 'feedback.test',
    });
    initTelemetry();
    expect(isPending()).toBe(true);
    tel.event('clubhouse.telemetry.test');
    settings.destinations[0].enabled = true;
    expect(await enableTelemetry()).toBe(true);
    expect(runtime.event.mock.calls.map(([name]) => name)).toEqual(['clubhouse.telemetry.enabled']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('prunes only for queue users, preserves queued data on ordinary restart and stops the timer', async () => {
    vi.useFakeTimers();
    settings.destinations.push(azure);
    await enableTelemetry();
    expect(deps.prune).toHaveBeenCalledWith('queue');
    await vi.advanceTimersByTimeAsync(900_000);
    expect(deps.prune).toHaveBeenCalledTimes(2);
    settings.destinations.pop();
    await restartTelemetry();
    expect(deps.deleteQueue).not.toHaveBeenCalled();
    expect(runtime.event).not.toHaveBeenCalledWith('clubhouse.telemetry.disabled');
    await vi.advanceTimersByTimeAsync(900_000);
    expect(deps.prune).toHaveBeenCalledTimes(2);
    await restartTelemetry({ clearOffline: true });
    expect(deps.deleteQueue).toHaveBeenCalledOnce();
  });

  it('waits for a targeted flush and ignores unrelated destinations and metrics', async () => {
    const flush = deferred();
    const flushing = deferred();
    await enableTelemetry();
    expect(await sendTestEvent('azure')).toEqual({ ok: false, reason: 'not_enabled' });
    runtime.forceFlush.mockImplementation(() => { flushing.resolve(); return flush.promise; });
    const trace = { signal: 'traces', destination: 'otlp', ok: true, at: Date.now() };
    runtime.recentExports.mockReturnValue([
      trace, { ...trace, destination: 'azure', ok: false }, { ...trace, signal: 'metrics', ok: false },
    ]);
    const result = sendTestEvent('otlp', 77);
    await flushing.promise;
    flush.resolve();
    expect(runtime.recentExports).not.toHaveBeenCalled();
    expect(await result).toMatchObject({ ok: true, exports: [trace] });
    const attrs = [ATTR.telemetryDestination('otlp')];
    expect(runtime.flow).toHaveBeenCalledWith('clubhouse.telemetry.test', { attrs }, expect.any(Function));
    expect(runtime.event).toHaveBeenLastCalledWith('clubhouse.telemetry.test', attrs);
    expect(runtime.forceFlush).toHaveBeenCalledExactlyOnceWith(77);
    runtime.recentExports.mockReturnValueOnce([]);
    expect(await sendTestEvent('otlp')).toMatchObject({ ok: false, exports: [] });
    const mixed = [trace, { ...trace, signal: 'logs', ok: false }];
    runtime.recentExports.mockReturnValueOnce(mixed);
    expect(await sendTestEvent('otlp')).toMatchObject({ ok: false, exports: mixed });
  });

  it('detaches before waiting for shutdown, then clears the queue and rotates local identity on request', async () => {
    const closing = deferred();
    const shutdown = deferred();
    runtime.shutdown.mockImplementation(() => { closing.resolve(); return shutdown.promise; });
    await enableTelemetry();
    const disabling = disableTelemetry({ deleteLocalData: true });
    await closing.promise;
    shutdown.resolve();
    expect(runtime.event).toHaveBeenLastCalledWith('clubhouse.telemetry.disabled');
    expect(runtime.shutdown).toHaveBeenCalledWith(3000);
    expect(isRunning()).toBe(false);
    expect(deps.deleteQueue).not.toHaveBeenCalled();
    await disabling;
    expect(getActiveDestinations()).toEqual([]);
    expect(deps.deleteQueue).toHaveBeenCalledOnce();
    expect(settings).not.toHaveProperty('installId');
    expect(settings).not.toHaveProperty('hashSalt');
    expect(settings).not.toHaveProperty('hashSaltSince');
    expect(deps.update).toHaveBeenCalledBefore(deps.deleteSalt);
    expect(deps.deleteSalt).toHaveBeenCalledBefore(deps.restart);
  });
});
