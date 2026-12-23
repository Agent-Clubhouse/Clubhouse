/** Real stores, controls, preconditions and bootstrap; only encryption and exporter/network are fake. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { removeTestTempDir } from '../../../test/temp-dir';
import { asyncOnlySafeStorage, fakeKeychain } from '../telemetry/__test-utils__/fake-safe-storage';
import type { TelemetryRuntime } from '../telemetry/types';
import type { SdkDestination } from '../telemetry/destinations/types';

const h = vi.hoisted(() => ({ dir: '', storage: {} as Record<string, unknown>, log: vi.fn(), broadcast: vi.fn(), attrs: vi.fn(),
  sdk: vi.fn(), azure: vi.fn(), otlp: vi.fn(), loadSdk: vi.fn(), flush: vi.fn(),
  requests: [] as Array<{ kind: string; endpoint: string; credential: string }>, starts: 0,
}));
vi.mock('electron', async () => {
  const actual = await vi.importActual<typeof import('../../__mocks__/electron')>('../../__mocks__/electron');
  return { ...actual, app: { ...actual.app, getPath: () => h.dir }, safeStorage: new Proxy({}, { get: (_target, key) => h.storage[key as string] }) };
});
vi.mock('./log-service', () => ({ appLog: h.log, rendererLog: h.log }));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: h.broadcast, onWindowBroadcast: () => () => {} }));
vi.mock('../telemetry/local-control', () => ({ syncLocalRecording: async () => {}, restartLocalRecording: async () => {}, getLogDir: () => path.join(h.dir, 'logs') }));
vi.mock('../telemetry/lazy-chunks', () => ({ loadSdk: h.loadSdk,
  loadAzureDestination: async () => ({ createAzureExporters: h.azure }), loadOtlpDestination: async () => ({ createOtlpExporters: h.otlp }),
  loadFramebriarDestination: async () => { throw new Error('No developer exporter in this test.'); },
}));

import { applyTelemetryExport, prepareTelemetryExport, readTelemetryExport } from './telemetry-export-settings';
import * as control from '../telemetry/control';
import * as settings from '../telemetry/settings';
import { readSecrets, writeSecrets, updateSecrets, deleteSecrets } from '../telemetry/secret-store';
import * as experimental from './experimental-settings';
import { createIdentity, isValidIdentity } from '../telemetry/ids';
import { disableTelemetry, enableTelemetry, getActiveDestinations, isRunning } from '../telemetry/bootstrap';
import { resetAllSettingsStoresForTests } from './settings-store';
import { TELEMETRY_CONSENT_VERSION } from '../../shared/telemetry/settings-types';
import { currentBoundTelemetryOperation } from '../telemetry/mutation-lock';

const SECRET_A = 'synthetic-private-interleave-A';
const SECRET_B = 'synthetic-private-interleave-B';
const CS = (host: string, secret = SECRET_A) => `InstrumentationKey=12345678-1234-1234-1234-123456789abc;IngestionEndpoint=https://${host}/;Extra=${secret}`;
const HOST_A = 'westus.applicationinsights.azure.com';
const HOST_B = 'eastus.applicationinsights.azure.com';
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function fakeExporters(kind: string, endpoint: string, credential: string) {
  const exporter = { export: (_items: unknown, cb: (result: { code: number }) => void) => { h.requests.push({ kind, endpoint, credential }); cb({ code: 0 }); }, shutdown: async () => {}, forceFlush: async () => {} };
  return { spanExporter: exporter, metricExporter: exporter, logExporter: exporter };
}
function fakeRuntime(destinations: SdkDestination[]): TelemetryRuntime {
  h.starts++;
  const send = () => { for (const d of destinations) d.exporters.spanExporter.export([], () => {}); };
  return {
    level: 'standard', flow: (_name, opts, fn) => { h.attrs(opts.attrs); send(); return fn({} as never); }, step: (_name, fn) => fn({} as never),
    event: (name, attrs) => { h.attrs(attrs); if (name === 'clubhouse.telemetry.test') send(); }, count: () => {}, exception: () => {},
    activeTraceIds: () => undefined, traceparent: () => undefined, withRemoteParent: (_p, fn) => fn(),
    replaySpan: () => {}, replayTree: () => {}, preview: () => [], destinationHealth: () => ({}),
    recentExports: () => destinations.map(d => ({ at: Date.now(), destination: d.id, signal: 'traces', ok: true })),
    forceFlush: () => h.flush(), shutdown: async () => {},
  };
}
beforeEach(async () => {
  h.dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'telemetry-bound-'));
  h.storage = asyncOnlySafeStorage(fakeKeychain());
  vi.clearAllMocks(); resetAllSettingsStoresForTests(); h.requests = []; h.starts = 0;
  h.azure.mockImplementation((options: { connectionString: string }) => fakeExporters('azure', /IngestionEndpoint=([^;]+)/.exec(options.connectionString)![1], options.connectionString));
  h.otlp.mockImplementation((options: { endpoint: string; headers?: Record<string, string> }) => fakeExporters('otlp', options.endpoint, options.headers?.authorization ?? ''));
  h.sdk.mockImplementation((options: { destinations: SdkDestination[] }) => fakeRuntime(options.destinations));
  h.loadSdk.mockImplementation(async () => ({ startSdk: h.sdk })); h.flush.mockResolvedValue(undefined);
  await experimental.setStoredFlag('telemetry', true);
  await writeSecrets({ connectionString: CS(HOST_A), otlpHeaders: { authorization: SECRET_A } });
  await settings.updateTelemetrySettings(s => ({ ...s, consentVersion: TELEMETRY_CONSENT_VERSION, destinations: s.destinations.map(d => ({ ...d, enabled: false,
    ...(d.kind === 'azure' ? { confirmedHost: HOST_A } : {}),
    ...(d.kind === 'otlp' ? { confirmedHost: 'collector-a.example', otlp: { endpoint: 'https://collector-a.example', headerNames: ['authorization'], temporality: 'cumulative' as const } } : {}),
    ...(d.kind === 'framebriar' ? { framebriar: { userOff: true } } : {}),
  })) }));
});
afterEach(async () => { await disableTelemetry(); vi.restoreAllMocks(); await removeTestTempDir(h.dir); });
function files() {
  return Object.fromEntries(['telemetry-settings.json', 'telemetry-secret.bin', 'experimental-settings.json'].map(name => [name, fs.readFileSync(path.join(h.dir, name)).toString('base64')]));
}
function noLeak(result: unknown) {
  for (const secret of [SECRET_A, SECRET_B]) {
    expect(JSON.stringify([result, h.log.mock.calls, h.broadcast.mock.calls, h.attrs.mock.calls,
      h.sdk.mock.calls.map(call => call[0].resourceAttributes)])).not.toContain(secret);
    for (const name of fs.readdirSync(h.dir)) if (fs.statSync(path.join(h.dir, name)).isFile()) expect(fs.readFileSync(path.join(h.dir, name), 'utf8')).not.toContain(secret);
  }
}
async function active(kind: 'azure' | 'otlp') {
  await settings.updateTelemetrySettings(s => settings.withDestination(s, kind, d => ({ ...d, enabled: true })));
  expect(await enableTelemetry()).toBe(true); h.requests = [];
}

describe('turning a destination off through the dispatcher', () => {
  it.each(['azure', 'otlp'] as const)('turns %s off with both destinations on and keeps the other exporting', async destination => {
    const remaining = destination === 'azure' ? 'otlp' : 'azure';
    await settings.updateTelemetrySettings(s => ({ ...s, destinations: s.destinations.map(d => d.kind === 'azure' || d.kind === 'otlp' ? { ...d, enabled: true } : d) }));
    expect(await enableTelemetry()).toBe(true);
    expect(getActiveDestinations().map(d => d.id).sort()).toEqual(['azure', 'otlp']);
    const remainingBefore = structuredClone(settings.findDestination(settings.getTelemetrySettings(), remaining));

    const result = await applyTelemetryExport(await prepareTelemetryExport({ destination, enabled: false }), () => {});
    expect(result.ok).toBe(true); expect(h.starts).toBe(2); expect(isRunning()).toBe(true);
    expect(getActiveDestinations().map(d => d.id)).toEqual([remaining]);
    expect(settings.findDestination(settings.getTelemetrySettings(), destination)!.enabled).toBe(false);
    expect(settings.findDestination(settings.getTelemetrySettings(), remaining)).toEqual(remainingBefore);

    h.requests = [];
    expect((await control.sendTest(remaining)).ok).toBe(true);
    expect(h.requests.length).toBeGreaterThan(0);
    expect(h.requests.map(r => r.kind).every(kind => kind === remaining)).toBe(true);
    expect((await control.setEnabled(destination, true, { host: destination === 'azure' ? HOST_A : 'collector-a.example' })).ok).toBe(true);
    expect(getActiveDestinations().map(d => d.id).sort()).toEqual(['azure', 'otlp']); noLeak(result);
  });

  it('releases settings, secrets and opt-in writers, and leaves bookkeeping of the removed history upload alone', async () => {
    await active('otlp');
    // Written by versions that could upload old records; kept on disk, read by nothing.
    const kept = { backfilledThrough: 3, backfillProgress: { log: { t: 4, n: 1 } } };
    await settings.updateTelemetrySettings(s => settings.withDestination(s, 'otlp', d => ({ ...d, ...kept })));
    const result = await applyTelemetryExport(await prepareTelemetryExport({ destination: 'otlp', enabled: false }), () => {});
    expect(result.ok).toBe(true);
    expect(settings.findDestination(settings.getTelemetrySettings(), 'otlp')).toMatchObject({ enabled: false, ...kept });
    await settings.updateTelemetrySettings(s => ({ ...s, sampleRate: 0.75 }));
    await updateSecrets(s => ({ ...s, otlpHeaders: { authorization: SECRET_B } }));
    await experimental.setStoredFlag('telemetry', false);
    expect(h.requests).toEqual([]); noLeak(result);
  });

  it('reports a shutdown failure without disclosing it, and releases the settings writer', async () => {
    h.sdk.mockImplementation((options: { destinations: SdkDestination[] }) => ({ ...fakeRuntime(options.destinations), shutdown: async () => { throw new Error(SECRET_B); } }));
    await active('otlp');
    const result = await applyTelemetryExport(await prepareTelemetryExport({ destination: 'otlp', enabled: false }), () => {});
    expect(result.ok).toBe(false);
    expect(settings.findDestination(settings.getTelemetrySettings(), 'otlp')!.enabled).toBe(false);
    await settings.updateTelemetrySettings(s => ({ ...s, sampleRate: 0.75 })); noLeak(result);
  });
});

describe('versioned destination operation interleavings', () => {
  it('derives Azure preview and operation from the same settings/secret tuple, not getStatus host A', async () => {
    await writeSecrets({ connectionString: CS(HOST_B, SECRET_B) });
    const read = vi.spyOn(control, 'getStatus');
    const plan = await prepareTelemetryExport({ destination: 'azure', test_connection: true });
    expect(read).not.toHaveBeenCalled(); expect(plan.preview.endpoint_host).toBe(HOST_B);
    expect(plan.target).toMatchObject({ kind: 'azure', scheme: 'https', host: HOST_B, port: 443 });
    expect(Object.isFrozen(plan.secrets)).toBe(true); noLeak(plan.preview);
  });
  it.each(['settings', 'secrets', 'opt-in', 'identity'] as const)('refuses a changed %s revision before any effect or dispatch', async source => {
    const plan = await prepareTelemetryExport({ destination: 'azure', enabled: true, test_connection: true });
    if (source === 'settings') await settings.updateTelemetrySettings(s => ({ ...s, sampleRate: 0.5 }));
    if (source === 'secrets') await writeSecrets({ connectionString: CS(HOST_B, SECRET_B) });
    if (source === 'opt-in') await experimental.setStoredFlag('telemetry', false);
    if (source === 'identity') await settings.updateTelemetrySettings(s => ({ ...s, ...createIdentity() }));
    const before = files();
    const result = await applyTelemetryExport(plan, () => {});
    expect(result).toMatchObject({ ok: false, completed: [], outcome: 'not_applied' });
    expect(h.requests).toEqual([]); expect(h.starts).toBe(0); expect(files()).toEqual(before); noLeak(result);
    // The same approval cannot be revived by retrying its old plan.
    expect((await applyTelemetryExport(plan, () => {})).ok).toBe(false);
  });
  it('refuses Azure A→B queued after the early check but before operation admission', async () => {
    const plan = await prepareTelemetryExport({ destination: 'azure', enabled: true, test_connection: true });
    let changed: Promise<void> | undefined;
    const result = await applyTelemetryExport(plan, () => { changed ??= writeSecrets({ connectionString: CS(HOST_B, SECRET_B) }); });
    await changed;
    expect(result).toMatchObject({ ok: false, completed: [] }); expect(h.requests).toEqual([]); expect(h.starts).toBe(0); noLeak(result);
  });
  it('uses the real precondition prepare/check before logical commit; cancellation changes no files', async () => {
    const plan = await prepareTelemetryExport({ destination: 'otlp', detail_level: 'errors' });
    const entered = deferred(), resume = deferred(); let allowed = true;
    const original = settings.updateTelemetrySettings;
    vi.spyOn(settings, 'updateTelemetrySettings').mockImplementation((fn, precondition) => {
      if (precondition?.telemetryMutation) {
        const prepare = precondition.prepare;
        precondition.prepare = async () => { await prepare(); entered.release(); await resume.promise; };
      }
      return original(fn, precondition);
    });
    const before = files();
    const pending = applyTelemetryExport(plan, () => { if (!allowed) throw new Error(SECRET_B); });
    await entered.promise; allowed = false; resume.release();
    const result = await pending;
    expect(result).toMatchObject({ ok: false, completed: [] }); expect(files()).toEqual(before); expect(h.requests).toEqual([]); noLeak(result);
    // Refusal released the holder; an ordinary no-token writer remains live.
    await settings.updateTelemetrySettings(s => ({ ...s, sampleRate: 0.75 }));
  });
  it('serializes a settings writer while secret encryption/durable commit is awaiting', async () => {
    const plan = await prepareTelemetryExport({ destination: 'otlp', headers: [{ name: 'authorization', value: SECRET_B }] });
    const entered = deferred(), resume = deferred(); const encrypt = h.storage.encryptStringAsync as (value: string) => Promise<Buffer>;
    h.storage.encryptStringAsync = async (value: string) => { entered.release(); await resume.promise; return encrypt(value); };
    const pending = applyTelemetryExport(plan, () => {}); await entered.promise;
    let newerCommitted = false;
    const newer = settings.updateTelemetrySettings(s => ({ ...s, sampleRate: 0.75 })).then(() => { newerCommitted = true; });
    await tick(); expect(newerCommitted).toBe(false); resume.release();
    expect((await pending).ok).toBe(true); await newer;
    expect(settings.getTelemetrySettings().sampleRate).toBe(0.75); expect(h.requests).toEqual([]);
  });
  it('checks the bound startup after its SDK await and fences late cancelled exporters', async () => {
    const plan = await prepareTelemetryExport({ destination: 'azure', enabled: true, test_connection: true });
    const entered = deferred(), resume = deferred(); let allowed = true;
    h.loadSdk.mockImplementation(async () => { entered.release(); await resume.promise; return { startSdk: h.sdk }; });
    const pending = applyTelemetryExport(plan, () => { if (!allowed) throw new Error(SECRET_B); });
    await entered.promise; allowed = false; resume.release();
    const result = await pending;
    expect(result.ok).toBe(false); expect(h.sdk).not.toHaveBeenCalled(); expect(h.requests).toEqual([]); noLeak(result);
    await updateSecrets(s => ({ ...s, connectionString: CS(HOST_B, SECRET_B) }));
  });
  it.each(['settings', 'secrets', 'opt-in', 'identity'] as const)('pins startup through its await while a %s writer waits for the holder', async source => {
    const plan = await prepareTelemetryExport({ destination: 'azure', connection_string: CS(HOST_B, SECRET_B), enabled: true, test_connection: true });
    const entered = deferred(), resume = deferred();
    h.loadSdk.mockImplementation(async () => { entered.release(); await resume.promise; return { startSdk: h.sdk }; });
    const pending = applyTelemetryExport(plan, () => {}); await entered.promise;
    let changed = false;
    const newer = (source === 'settings' ? settings.updateTelemetrySettings(s => ({ ...s, sampleRate: 0.5 }))
      : source === 'secrets' ? writeSecrets({ connectionString: CS(HOST_A) })
      : source === 'opt-in' ? experimental.setStoredFlag('telemetry', false)
      : settings.updateTelemetrySettings(s => ({ ...s, ...createIdentity() }))).then(() => { changed = true; });
    await tick(); expect(changed).toBe(false); resume.release();
    const result = await pending; await newer;
    expect(result).toMatchObject({ ok: true, test: { ok: true, endpoint_host: HOST_B } });
    expect(h.requests.length).toBeGreaterThan(0); expect(h.requests.every(r => r.endpoint === `https://${HOST_B}/` && r.credential.includes(SECRET_B))).toBe(true); noLeak(result);
  });
  it('does not test an Azure runtime with the newer configuration’s credentials', async () => {
    await active('azure'); await writeSecrets({ connectionString: CS(HOST_B, SECRET_B) });
    const plan = await prepareTelemetryExport({ destination: 'azure', test_connection: true });
    const result = await applyTelemetryExport(plan, () => {});
    expect(result).toMatchObject({ ok: true, test: { ok: false, endpoint_host: HOST_B } });
    expect(h.requests).toEqual([]); noLeak(result);
  });
  it('does not validate a newer install identity with the prior runtime', async () => {
    await active('azure');
    await settings.updateTelemetrySettings(s => ({ ...s, ...createIdentity() }));
    const plan = await prepareTelemetryExport({ destination: 'azure', test_connection: true });
    const result = await applyTelemetryExport(plan, () => {});
    expect(result).toMatchObject({ ok: true, test: { ok: false } }); expect(h.requests).toEqual([]); noLeak(result);
  });
  it('pins a late test completion to A while a secret-only update to B waits', async () => {
    await active('azure');
    const plan = await prepareTelemetryExport({ destination: 'azure', test_connection: true });
    const entered = deferred(), resume = deferred(); h.flush.mockImplementation(async () => { entered.release(); await resume.promise; });
    const pending = applyTelemetryExport(plan, () => {}); await entered.promise;
    let newerCommitted = false;
    const newer = writeSecrets({ connectionString: CS(HOST_B, SECRET_B) }).then(() => { newerCommitted = true; });
    await tick(); expect(newerCommitted).toBe(false); resume.release();
    const result = await pending; await newer;
    expect(result).toMatchObject({ ok: true, test: { ok: true, endpoint_host: HOST_A } });
    expect(h.requests.length).toBeGreaterThan(0); expect(h.requests.every(r => r.endpoint === `https://${HOST_A}/` && r.credential.includes(SECRET_A))).toBe(true); noLeak(result);
    expect((await readTelemetryExport()).destinations.find(d => d.kind === 'azure')).toMatchObject({ endpoint_host: HOST_B, health: { state: 'pending' } });
  });
  it.each(['azure', 'otlp'] as const)('stable %s enable/test uses exactly the immutable target and credentials', async destination => {
    const plan = await prepareTelemetryExport({ destination, enabled: true, test_connection: true,
      ...(destination === 'azure' ? { connection_string: CS(HOST_B, SECRET_B) } : { endpoint: 'https://collector-b.example:8443/private', headers: [{ name: 'authorization', value: SECRET_B }] }) });
    const result = await applyTelemetryExport(plan, () => {});
    expect(result).toMatchObject({ ok: true, test: { ok: true, endpoint_host: plan.host } });
    expect(h.requests.length).toBeGreaterThan(0); expect(h.requests.every(r => r.credential.includes(SECRET_B))).toBe(true);
    expect(isValidIdentity(settings.getTelemetrySettings())).toBe(true); noLeak(result);
  });
  it.each([undefined, false])('reconfigures enabled OTLP A→B with enabled=%s', async enabled => {
    await active('otlp');
    const plan = await prepareTelemetryExport({ destination: 'otlp', endpoint: 'https://collector-b.example:8443/private', headers: [{ name: 'authorization', value: SECRET_B }], test_connection: true, ...(enabled === undefined ? {} : { enabled }) });
    const result = await applyTelemetryExport(plan, () => {});
    expect(result).toMatchObject({ ok: true, test: { ok: enabled !== false, endpoint_host: 'collector-b.example:8443' } });
    if (enabled === false) expect(h.requests).toEqual([]);
    else { expect(h.requests.length).toBeGreaterThan(0); expect(h.requests.every(r => r.endpoint === 'https://collector-b.example:8443/private' && r.credential === SECRET_B)).toBe(true); }
    noLeak(result);
  });
  it('leaves first identity creation on the existing final startup path', async () => {
    await settings.updateTelemetrySettings(s => ({ ...s, destinations: s.destinations.map(d => d.kind === 'framebriar' ? d : { ...d, enabled: true }) }));
    expect(isValidIdentity(settings.getTelemetrySettings())).toBe(false);
    let identityWrites = 0;
    const original = settings.updateTelemetrySettings;
    vi.spyOn(settings, 'updateTelemetrySettings').mockImplementation((fn, precondition) => original(current => {
      const candidate = fn(current);
      if (candidate.installId !== current.installId) identityWrites++;
      return candidate;
    }, precondition));
    const plan = await prepareTelemetryExport({ destination: 'azure', connection_string: CS(HOST_B, SECRET_B) });
    const result = await applyTelemetryExport(plan, () => {});
    expect(result.ok).toBe(true); expect(h.starts).toBe(1); expect(isValidIdentity(settings.getTelemetrySettings())).toBe(true);
    // The existing fenced identity update is made exactly once.
    expect(identityWrites).toBe(1);
    expect(h.requests).toEqual([]); noLeak(result);
  });
  it('records first consent through the normal enable path for a retained pre-consent On entry', async () => {
    await settings.updateTelemetrySettings(s => ({ ...settings.withDestination(s, 'azure', d => ({ ...d, enabled: true })), consentVersion: 0 }));
    const plan = await prepareTelemetryExport({ destination: 'azure', connection_string: CS(HOST_B, SECRET_B), enabled: true, test_connection: true });
    expect(plan.preview.consent).toBe(true);
    const result = await applyTelemetryExport(plan, () => {});
    expect(result).toMatchObject({ ok: true, test: { ok: true } });
    expect(settings.getTelemetrySettings().consentVersion).toBeGreaterThanOrEqual(TELEMETRY_CONSENT_VERSION);
    expect(experimental.peekStoredFlag('telemetry')).toBe('true'); noLeak(result);
  });
  it('reports partial persistence without overwriting a newer secret or dispatching the failed target', async () => {
    await active('otlp');
    const plan = await prepareTelemetryExport({ destination: 'otlp', endpoint: 'https://collector-b.example', headers: [{ name: 'authorization', value: SECRET_B }] });
    const rename = fs.promises.rename;
    let settingsWrites = 0;
    vi.spyOn(fs.promises, 'rename').mockImplementation((source, target) => String(target).endsWith('telemetry-settings.json') && ++settingsWrites > 1 ? Promise.reject(new Error(SECRET_B)) : rename(source, target));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await applyTelemetryExport(plan, () => {});
    expect(result).toMatchObject({ ok: false, outcome: 'partially_applied' }); expect(h.requests).toEqual([]);
    expect(settings.getTelemetrySettings().destinations.find(d => d.kind === 'otlp')!.enabled).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(h.dir, 'telemetry-settings.json'), 'utf8')).destinations.find((d: { kind: string }) => d.kind === 'otlp').enabled).toBe(false);
    expect(await enableTelemetry()).toBe(false); expect(h.requests).toEqual([]);
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(SECRET_B);
    await updateSecrets(s => ({ ...s, otlpHeaders: { authorization: SECRET_A } }));
    expect((await readSecrets()).otlpHeaders).toEqual({ authorization: SECRET_A }); noLeak(result);
  });
  it('releases serialization after an exporter failure and keeps the default-off/no-token path', async () => {
    h.azure.mockImplementation(() => { throw new Error(SECRET_B); });
    const plan = await prepareTelemetryExport({ destination: 'azure', enabled: true });
    const result = await applyTelemetryExport(plan, () => {});
    expect(result.ok).toBe(false); expect(h.requests).toEqual([]); noLeak(result);
    await deleteSecrets(); expect(await readSecrets()).toEqual({});
    expect(currentBoundTelemetryOperation()).toBeUndefined();
  });
  it('keeps credential-bearing SDK diagnostics and export metadata out of log calls', async () => {
    h.sdk.mockImplementation(options => {
      options.diagLog('warn', SECRET_B); options.exportLog('warn', SECRET_B, { private: SECRET_B });
      return fakeRuntime(options.destinations);
    });
    const plan = await prepareTelemetryExport({ destination: 'azure', enabled: true, test_connection: true });
    const result = await applyTelemetryExport(plan, () => {});
    expect(result.ok).toBe(true); noLeak(result);
  });
});
