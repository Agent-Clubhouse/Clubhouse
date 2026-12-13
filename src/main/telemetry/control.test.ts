import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from 'electron';
import { TELEMETRY_SETTINGS } from '../../shared/settings-definitions';

const state = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  secrets: {} as { connectionString?: string; otlpHeaders?: Record<string, string> },
  storage: 'available' as 'available' | 'weak' | 'unavailable',
  running: false,
  afterSettingsCommit: null as (() => void) | null,
  calls: [] as string[],
  /** Destination ids the fake runtime is exporting to. */
  active: [] as string[],
  /** Destination ids that fail to start, with their reason. */
  startErrors: {} as Record<string, string>,
}));

type Entry = { id: string; kind: string; enabled: boolean; level: string; preset: string; confirmedHost?: string; otlp?: { endpoint: string; headerNames: string[]; temporality: string } };
const entries = () => state.settings.destinations as Entry[];
const entry = (id: string) => entries().find((d) => d.id === id)!;
function setEntry(id: string, patch: Partial<Entry>): void {
  state.settings = { ...state.settings, destinations: entries().map((d) => (d.id === id ? { ...d, ...patch } : d)) };
}
const syncActive = () => {
  // Like the runtime: Framebriar starts only when Feedback's source resolves, and binds to its session.
  const fb = currentFramebriarExport();
  state.active = (state.settings.destinations as Entry[])
    .filter((d) => d.enabled && !state.startErrors[d.id] && (d.kind !== 'framebriar' || fb))
    .map((d) => d.id);
  setBoundFramebriarSession(state.active.includes('framebriar') ? fb!.sessionId : null);
};

vi.mock('./settings', async (importActual) => {
  const actual = await importActual<typeof import('./settings')>();
  return {
    ...actual,
    getTelemetrySettings: () => state.settings,
    updateTelemetrySettings: async (fn: (s: Record<string, unknown>) => Record<string, unknown>, precondition?: { check: () => void }) => {
      precondition?.check();
      state.settings = fn(state.settings);
      state.afterSettingsCommit?.();
      return state.settings;
    },
    migrateLegacySecrets: async () => true,
    recordExportOptIn: async (precondition?: { check: () => void }) => { precondition?.check(); },
  };
});

vi.mock('./secret-store', () => ({
  readSecrets: async () => state.secrets,
  updateSecrets: async (
    fn: (s: typeof state.secrets) => typeof state.secrets,
    precondition?: { check: () => void; committed?: () => void },
  ) => {
    precondition?.check();
    state.secrets = JSON.parse(JSON.stringify(fn(state.secrets)));
    precondition?.committed?.();
    return state.secrets;
  },
  getSecureStorageState: async () => state.storage,
}));

const localSalt = vi.hoisted(() => ({ deleted: 0 }));
const backfillCalls = vi.hoisted(() => [] as string[]);
vi.mock('./backfill', () => ({
  captureDestinationDisabled: (_id: string, stopped: { destination?: { enabled: boolean } }) => stopped.destination?.enabled
    ? { finish: async () => { backfillCalls.push(`disabled:${_id}`); } } : null,
  noteDestinationEnabled: (id: string) => { backfillCalls.push(`enabled:${id}`); },
  noteDestinationDisabled: async (id: string) => { backfillCalls.push(`disabled:${id}`); },
  dismissBackfill: (id: string) => { backfillCalls.push(`dismissed:${id}`); },
}));
const localRecording = vi.hoisted(() => ({ restarts: 0 }));
vi.mock('./local-control', async (importActual) => ({ ...await importActual<typeof import('./local-control')>(), restartLocalRecording: async () => { localRecording.restarts++; } }));
vi.mock('./local-salt', () => ({ deleteLocalSalt: () => { localSalt.deleted++; } }));
vi.mock('./bootstrap', () => ({
  beginDestinationChange: () => () => {},
  invalidateDestination: () => ({}),
  isRunning: () => state.running,
  getLastStartError: () => undefined,
  getDestinationStartError: (id: string) => state.startErrors[id],
  getActiveDestinations: () => state.active.map((id) => ({ id, kind: id })),
  describeDestinationError: (r: string) => `error:${r}`,
  enableTelemetry: async () => {
    state.calls.push('enable');
    state.running = true;
    syncActive();
    return true;
  },
  restartTelemetry: async (o?: { clearOffline?: boolean }) => {
    state.calls.push(`restart:${o?.clearOffline ? 'clear' : 'keep'}`);
    syncActive();
    return true;
  },
  disableTelemetry: async () => {
    state.calls.push('disable');
    state.running = false;
    state.active = [];
  },
  sendTestEvent: async (id: string) => ({ ok: false, exports: [{ signal: 'traces', destination: id, ok: false, at: 1, httpStatus: 404 }] }),
}));

vi.mock('./offline', () => ({
  countOfflineItems: async () => 3,
  getOfflineDir: () => '/tmp/none',
  deleteOfflineData: async () => {},
}));

import * as control from './control';
import * as backfill from './backfill';
import { migrateTelemetrySettings } from './settings';
import {
  currentFramebriarExport, notifyFramebriarConnectionChanged, setBoundFramebriarSession, setFramebriarTelemetrySource,
} from './destinations/framebriar-source';

const HOST = 'westus2-1.in.applicationinsights.azure.com';
const CS = 'InstrumentationKey=00000000-0000-4000-8000-00000000abcd;IngestionEndpoint=https://westus2-1.in.applicationinsights.azure.com/';

beforeEach(() => {
  state.settings = { ...TELEMETRY_SETTINGS.defaults };
  state.secrets = {};
  state.storage = 'available';
  state.running = false;
  state.afterSettingsCommit = null;
  state.calls = [];
  state.active = [];
  state.startErrors = {};
});

describe('telemetry settings control', () => {
  it('captures Off before its commit, and gives only the stopped ticket to an internal deferrer', async () => {
    state.secrets.connectionString = CS;
    await control.setEnabled('azure', true, { consent: true, host: HOST });
    const stopped = entry('azure');
    const capture = vi.spyOn(backfill, 'captureDestinationDisabled');
    state.afterSettingsCommit = () => {
      expect(capture).toHaveBeenCalledWith('azure', { destination: stopped, runtime: null });
    };
    const pending: Array<() => Promise<void>> = [];
    const check = () => {};
    const before = backfillCalls.length;
    expect(await control.setEnabled('azure', false, {}, {
      settings: { prepare: async () => {}, check }, optIn: { prepare: async () => {}, check }, afterOptIn: check,
      deferDisabledBookkeeping: finish => { pending.push(finish); },
    })).toMatchObject({ ok: true });
    expect(pending).toHaveLength(1);
    expect(backfillCalls.slice(before)).toEqual([]);
    await pending[0]();
    expect(backfillCalls.slice(before)).toEqual(['disabled:azure']);
  });

  it('normal Off callers still await the captured bookkeeping', async () => {
    state.secrets.connectionString = CS;
    await control.setEnabled('azure', true, { consent: true, host: HOST });
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(backfill, 'captureDestinationDisabled').mockReturnValue({ finish: async () => { entered(); await gate; } });
    let settled = false;
    const off = control.setEnabled('azure', false).then(result => { settled = true; return result; });
    await waiting;
    expect(settled).toBe(false); expect(entry('azure').enabled).toBe(false);
    release(); expect(await off).toMatchObject({ ok: true });
  });

  it('queues no bookkeeping for an already Off destination', async () => {
    const deferDisabledBookkeeping = vi.fn(); const check = () => {};
    expect(await control.setEnabled('azure', false, {}, {
      settings: { prepare: async () => {}, check }, optIn: { prepare: async () => {}, check }, afterOptIn: check,
      deferDisabledBookkeeping,
    })).toMatchObject({ ok: true });
    expect(deferDisabledBookkeeping).not.toHaveBeenCalled();
  });
  it.each([false, true])('applies telemetry enabled=%s after commit even when the request socket closes', async (enabled) => {
    await control.saveAzureConnectionString(CS);
    if (!enabled) await control.setEnabled('azure', true, { consent: true, host: HOST });
    const before = state.calls.length;
    let socketLive = true;
    const check = vi.fn(() => { if (!socketLive) throw new Error('authorization_changed: request socket closed'); });
    const preconditions = { settings: { prepare: async () => {}, check }, optIn: { prepare: async () => {}, check }, afterOptIn: vi.fn() };
    state.afterSettingsCommit = () => { socketLive = false; };

    expect(await control.setEnabled('azure', enabled, enabled ? { consent: true, host: HOST } : {}, preconditions)).toMatchObject({ ok: true });
    expect(socketLive).toBe(false);
    expect(entry('azure').enabled).toBe(enabled);
    expect(state.running).toBe(enabled);
    if (enabled) expect(state.calls.slice(before)).toContain('enable');
    else {
      expect(state.calls.slice(before)).toContain('disable');
      expect(backfillCalls).toContain('disabled:azure');
    }
  });

  it('keeps the same consent gates when a revision-fenced remote choice is supplied', async () => {
    await control.saveAzureConnectionString(CS);
    const check = vi.fn();
    const afterOptIn = vi.fn();
    const preconditions = { settings: { prepare: async () => {}, check }, optIn: { prepare: async () => {}, check }, afterOptIn };
    expect(await control.setEnabled('azure', true, {}, preconditions)).toMatchObject({ ok: false, reason: 'needs_confirmation', needs: ['consent', 'destination'], hosts: [HOST] });
    expect(afterOptIn).not.toHaveBeenCalled();
    expect(state.calls).not.toContain('enable');
    expect(await control.setEnabled('azure', true, { consent: true, host: HOST }, preconditions)).toMatchObject({ ok: true });
    expect(afterOptIn).toHaveBeenCalledOnce();
  });

  it('refuses a remote choice that loses its revision or pairing while prepare awaits', async () => {
    await control.saveAzureConnectionString(CS);
    const check = vi.fn().mockImplementationOnce(() => {}).mockImplementation(() => { throw new Error('authorization_changed'); });
    const preconditions = { settings: { prepare: async () => {}, check }, optIn: { prepare: async () => {}, check }, afterOptIn: vi.fn() };
    await expect(control.setEnabled('azure', true, { consent: true, host: HOST }, preconditions)).rejects.toThrow('authorization_changed');
    expect(entry('azure').enabled).toBe(false);
    expect(preconditions.afterOptIn).not.toHaveBeenCalled();
    expect(state.calls).not.toContain('enable');
  });

  it('masks the connection string in status: last four of the key plus the host', async () => {
    await control.saveAzureConnectionString(CS);
    const status = await control.getStatus();
    expect(status.azure).toEqual({ configured: true, ikeyLast4: 'abcd', host: 'westus2-1.in.applicationinsights.azure.com' });
    expect(JSON.stringify(status)).not.toContain('00000000-0000-4000-8000-00000000abcd');
    expect(status.offlineItems).toBe(3);
  });

  it('rejects bare instrumentation keys and non-App Insights hosts with plain explanations', async () => {
    const bare = await control.saveAzureConnectionString('00000000-0000-4000-8000-00000000abcd');
    expect(bare).toMatchObject({ ok: false, reason: 'bare_instrumentation_key' });
    expect((bare as { message: string }).message).toMatch(/retired in 2025/);
    const other = await control.saveAzureConnectionString('InstrumentationKey=00000000-0000-4000-8000-00000000abcd;IngestionEndpoint=https://collector.example.com/');
    expect(other).toMatchObject({ ok: false, reason: 'not_azure_ingestion_host' });
    expect(state.secrets).toEqual({});
  });

  it('asks before storing secrets with weak Linux storage, and remembers the answer', async () => {
    state.storage = 'weak';
    expect(await control.saveAzureConnectionString(CS)).toMatchObject({ ok: false, reason: 'needs_confirmation', needs: ['weak_storage'] });
    expect(state.secrets).toEqual({});
    expect(await control.saveAzureConnectionString(CS, { weakStorage: true })).toMatchObject({ ok: true });
    expect(state.settings.weakStorageAccepted).toBe(true);
    expect(state.secrets.connectionString).toBe(CS);
  });

  it('refuses to save secrets when secure storage is unavailable', async () => {
    state.storage = 'unavailable';
    expect(await control.saveAzureConnectionString(CS)).toMatchObject({ ok: false, reason: 'secure_storage_unavailable' });
  });

  it('asks for consent the first time, then starts at the configured level', async () => {
    await control.saveAzureConnectionString(CS);
    // One dialog: consent, naming the host (which also confirms it).
    expect(await control.setEnabled('azure', true)).toMatchObject({ ok: false, needs: ['consent', 'destination'], hosts: [HOST] });
    expect(state.calls).toEqual([]);
    expect(await control.setEnabled('azure', true, { consent: true })).toMatchObject({ ok: false, needs: ['destination'] });
    expect(await control.setEnabled('azure', true, { consent: true, host: HOST })).toMatchObject({ ok: true });
    expect(state.settings).toMatchObject({ consentVersion: 1 });
    expect(entry('azure')).toMatchObject({ enabled: true, level: 'standard', preset: 'all' });
    expect(entry('otlp').enabled).toBe(false);
    expect(state.calls).toEqual(['enable']);
  });

  it('lists every host that will receive data in the consent step', async () => {
    state.secrets.connectionString = CS;
    setEntry('azure', { enabled: true });
    await control.saveOtlpConfig({ endpoint: 'https://otlp.example.com', headers: [] });
    // Consent isn't recorded yet, so nothing is exporting. Azure is already
    // switched on, so consenting while turning OTLP on starts both: the
    // dialog names both hosts.
    const first = await control.setEnabled('otlp', true);
    expect(first).toMatchObject({
      ok: false, needs: ['consent', 'destination'], host: 'otlp.example.com',
      hosts: ['westus2-1.in.applicationinsights.azure.com', 'otlp.example.com'],
    });
    expect(await control.setEnabled('otlp', true, { consent: true, host: 'otlp.example.com' })).toMatchObject({ ok: true });
    setEntry('azure', { enabled: false });
    state.settings.consentVersion = 0;
    const both = await control.setEnabled('azure', true);
    expect(both).toMatchObject({ needs: ['consent', 'destination'], hosts: ['otlp.example.com', HOST] });
    expect(await control.setEnabled('azure', true, { consent: true, host: HOST })).toMatchObject({ ok: true });
    expect(entries().filter((d) => d.enabled).map((d) => d.id)).toEqual(['azure', 'otlp']);
  });

  it('requires confirming the OTLP host on first use and after it changes', async () => {
    state.settings.consentVersion = 1;
    expect(await control.saveOtlpConfig({ endpoint: 'https://otlp.example.com', headers: [{ name: 'x-api-key', value: 'k1234' }] })).toMatchObject({ ok: true });
    expect(await control.setEnabled('otlp', true)).toMatchObject({ ok: false, needs: ['destination'], host: 'otlp.example.com' });
    expect(await control.setEnabled('otlp', true, { host: 'otlp.example.com' })).toMatchObject({ ok: true });

    // Header values come back masked; an omitted value keeps the stored one.
    const status = await control.getStatus();
    expect(status.otlp.headers).toEqual([{ name: 'x-api-key', last4: '1234' }]);
    expect(await control.saveOtlpConfig({ endpoint: 'https://otlp.example.com', headers: [{ name: 'x-api-key' }] })).toMatchObject({ ok: true });
    expect(state.secrets.otlpHeaders).toEqual({ 'x-api-key': 'k1234' });

    // Changing the host of the running export needs a fresh confirmation, and clears the queue.
    expect(await control.saveOtlpConfig({ endpoint: 'https://other.example.net', headers: [] })).toMatchObject({
      ok: false, needs: ['destination'], host: 'other.example.net',
    });
    expect(entry('otlp').otlp?.endpoint).toBe('https://otlp.example.com');
    expect(await control.saveOtlpConfig({ endpoint: 'https://other.example.net', headers: [] }, { host: 'other.example.net' })).toMatchObject({ ok: true });
    // OTLP has no offline queue, so a new host only needs a restart.
    expect(state.calls.at(-1)).toBe('restart:keep');
  });

  it('adds a second destination alongside the first instead of switching', async () => {
    state.settings = { ...state.settings, consentVersion: 1 };
    setEntry('azure', { enabled: true });
    state.secrets.connectionString = CS;
    state.running = true;
    state.active = ['azure'];
    await control.saveOtlpConfig({ endpoint: 'http://localhost:4318', headers: [] });
    expect(await control.setEnabled('otlp', true)).toMatchObject({ ok: false, needs: ['destination'], host: 'localhost:4318' });
    expect(await control.setEnabled('otlp', true, { host: 'localhost:4318' })).toMatchObject({ ok: true });
    expect(entries().filter((d) => d.enabled).map((d) => d.id)).toEqual(['azure', 'otlp']);
    // Azure keeps its queue: nothing about its resource changed.
    expect(state.calls).toEqual(['restart:keep']);
    const status = await control.getStatus();
    expect(status.destinations.map((d) => [d.id, d.enabled, d.active])).toEqual([['azure', true, true], ['otlp', true, true], ['framebriar', false, false]]);

    // Turning one off leaves the other running; turning Azure off drops its queue.
    expect(await control.setEnabled('azure', false)).toMatchObject({ ok: true });
    expect(state.calls.at(-1)).toBe('restart:clear');
    expect(state.active).toEqual(['otlp']);
    expect(await control.setEnabled('otlp', false)).toMatchObject({ ok: true });
    expect(state.calls.at(-1)).toBe('disable');
  });

  it('confirms Azure (a non-OTLP kind) when it is added second, so nothing new sends without a dialog', async () => {
    state.settings = { ...state.settings, consentVersion: 1 };
    await control.saveOtlpConfig({ endpoint: 'http://localhost:4318', headers: [] });
    expect(await control.setEnabled('otlp', true, { host: 'localhost:4318' })).toMatchObject({ ok: true });
    await control.saveAzureConnectionString(CS);
    const second = await control.setEnabled('azure', true);
    expect(second).toMatchObject({
      ok: false, needs: ['destination'], host: 'westus2-1.in.applicationinsights.azure.com',
      hosts: ['localhost:4318', 'westus2-1.in.applicationinsights.azure.com'],
    });
    expect(entry('azure').enabled).toBe(false);
    expect(await control.setEnabled('azure', true, { host: 'westus2-1.in.applicationinsights.azure.com' })).toMatchObject({ ok: true });
    expect(entry('azure').confirmedHost).toBe('westus2-1.in.applicationinsights.azure.com');
  });

  it('asks again before a running Azure destination sends to a different resource host', async () => {
    state.settings = { ...state.settings, consentVersion: 1 };
    await control.saveAzureConnectionString(CS);
    expect(await control.setEnabled('azure', true, { host: 'westus2-1.in.applicationinsights.azure.com' })).toMatchObject({ ok: true });
    const other = 'InstrumentationKey=00000000-0000-4000-8000-00000000ffff;IngestionEndpoint=https://eastus-8.in.applicationinsights.azure.com/';
    expect(await control.saveAzureConnectionString(other)).toMatchObject({ ok: false, needs: ['destination'], host: 'eastus-8.in.applicationinsights.azure.com' });
    expect(state.secrets.connectionString).toBe(CS);
    expect(await control.saveAzureConnectionString(other, { host: 'eastus-8.in.applicationinsights.azure.com' })).toMatchObject({ ok: true });
    expect(entry('azure').confirmedHost).toBe('eastus-8.in.applicationinsights.azure.com');
    expect(state.calls.at(-1)).toBe('restart:clear');
  });

  it('changes one destination\'s filter while another fails to start, and shows that failure under it', async () => {
    state.settings = { ...state.settings, consentVersion: 1 };
    setEntry('azure', { enabled: true, confirmedHost: 'westus2-1.in.applicationinsights.azure.com' });
    setEntry('otlp', { enabled: true, confirmedHost: 'o.example', otlp: { endpoint: 'https://o.example', headerNames: [], temporality: 'cumulative' } });
    state.secrets.connectionString = CS;
    state.startErrors = { otlp: 'The endpoint is not a valid URL.' };
    state.running = true;
    syncActive();
    expect(await control.setFilter('azure', 'detailed', 'all')).toMatchObject({ ok: true });
    expect(state.calls).toEqual(['restart:keep']);
    const status = await control.getStatus();
    const byId = Object.fromEntries(status.destinations.map((d) => [d.id, d]));
    expect(byId.azure).toMatchObject({ active: true, level: 'detailed' });
    expect(byId.otlp).toMatchObject({ enabled: true, active: false, health: { state: 'error', message: 'The endpoint is not a valid URL.' } });
  });

  it('sets each destination its own level and preset', async () => {
    state.running = true;
    expect(await control.setFilter('otlp', 'errors', 'user_activity')).toMatchObject({ ok: true });
    expect(entry('otlp')).toMatchObject({ level: 'errors', preset: 'user_activity' });
    expect(entry('azure')).toMatchObject({ level: 'standard', preset: 'all' });
    expect(state.calls).toEqual(['restart:keep']);
    expect(await control.setFilter('otlp', 'loud' as never, 'all')).toMatchObject({ ok: false, reason: 'invalid_level' });
    expect(await control.setFilter('otlp', 'standard', 'nope' as never)).toMatchObject({ ok: false, reason: 'invalid_preset' });
    expect(await control.setFilter('pigeon', 'standard', 'all')).toMatchObject({ ok: false, reason: 'unknown_destination' });
  });

  it('validates OTLP headers and endpoints', async () => {
    expect(await control.saveOtlpConfig({ endpoint: 'http://otlp.example.com', headers: [] })).toMatchObject({ reason: 'https_required' });
    expect(await control.saveOtlpConfig({ endpoint: 'https://o.example', headers: [{ name: 'Host', value: 'x' }] })).toMatchObject({ reason: 'reserved_header_name' });
    expect(await control.saveOtlpConfig({ endpoint: 'https://o.example', headers: [{ name: 'bad name', value: 'x' }] })).toMatchObject({ reason: 'invalid_header_name' });
    expect(await control.saveOtlpConfig({ endpoint: 'https://o.example', headers: [{ name: 'a' }] })).toMatchObject({ reason: 'missing_header_value' });
    expect(await control.saveOtlpConfig({ endpoint: 'https://o.example', headers: [{ name: 'a', value: '1' }, { name: 'A', value: '2' }] })).toMatchObject({ reason: 'duplicate_header_name' });
  });

  it('restarts a running export when the filter, advanced settings or install id change', async () => {
    state.running = true;
    await control.setFilter('azure', 'errors', 'all');
    await control.setAdvanced({ sampleRate: 0.5, otlpTemporality: 'delta' });
    const before = state.settings.installId;
    const saltsDeleted = localSalt.deleted;
    await control.resetInstallId();
    // A reset salt can't come back from the local record's (#2920), and local recording moves to the new one.
    expect(localSalt.deleted).toBe(saltsDeleted + 1);
    expect(localRecording.restarts).toBeGreaterThan(0);
    expect(state.settings).toMatchObject({ sampleRate: 0.5 });
    expect(entry('azure').level).toBe('errors');
    expect(entry('otlp').otlp?.temporality).toBe('delta');
    expect(state.settings.installId).not.toBe(before);
    expect(state.settings.hashSalt).toBeDefined();
    expect(state.calls).toEqual(['restart:keep', 'restart:keep', 'restart:clear']);
    expect(await control.setAdvanced({ sampleRate: 2 })).toMatchObject({ ok: false, reason: 'invalid_sample_rate' });
  });

  it('notes a destination the user turned on for a backfill offer, and marks what it was sent when turned off (#2920)', async () => {
    backfillCalls.length = 0;
    state.secrets.connectionString = CS;
    expect(await control.setEnabled('azure', true, { consent: true, host: HOST })).toMatchObject({ ok: true });
    expect(backfillCalls).toEqual(['enabled:azure']);
    expect(await control.setEnabled('azure', false)).toMatchObject({ ok: true });
    expect(backfillCalls).toEqual(['enabled:azure', 'disabled:azure']);
  });

  it('marks live-sent history on every path that turns a destination off: clearing it, or deleting local data (#2920)', async () => {
    backfillCalls.length = 0;
    setEntry('azure', { enabled: true });
    setEntry('otlp', { enabled: true });
    await control.clearAzureConnectionString();
    await control.clearOtlpConfig();
    expect(backfillCalls).toEqual(['disabled:azure', 'disabled:otlp']);
    backfillCalls.length = 0;
    setEntry('azure', { enabled: true });
    await control.deleteLocalData();
    expect(backfillCalls).toContain('disabled:azure');
    expect(backfillCalls).not.toContain('disabled:otlp');
  });

  it('notes no offer when a destination already on is turned on again (#2920)', async () => {
    state.secrets.connectionString = CS;
    expect(await control.setEnabled('azure', true, { consent: true, host: HOST })).toMatchObject({ ok: true });
    backfillCalls.length = 0;
    expect(await control.setEnabled('azure', true, { consent: true, host: HOST })).toMatchObject({ ok: true });
    expect(backfillCalls).toEqual([]);
  });

  it('never notes an offer when export comes on without the user turning a destination on: Feedback reconnecting or a resume (#2920)', async () => {
    backfillCalls.length = 0;
    await control.syncFramebriarDestination();
    await control.resumeExport();
    expect(backfillCalls.filter((c) => c.startsWith('enabled:'))).toEqual([]);
  });

  it('shows a Phase 1 file without recorded consent as off, and asks for consent to turn it on', async () => {
    state.settings = { ...state.settings, consentVersion: 0 };
    setEntry('azure', { enabled: true });
    state.secrets.connectionString = CS;
    expect((await control.getStatus()).enabled).toBe(false);
    expect(await control.setEnabled('azure', true)).toMatchObject({ ok: false, needs: ['consent', 'destination'] });
    expect(await control.setEnabled('azure', true, { consent: true, host: HOST })).toMatchObject({ ok: true });
    expect(state.calls).toEqual(['enable']);
    expect((await control.getStatus()).enabled).toBe(true);
  });

  it('clearing a destination also removes an unmigrated Phase 1 plaintext secret', async () => {
    state.settings = { ...state.settings, legacyDestination: { kind: 'azure', connectionString: CS } };
    await control.clearOtlpConfig();
    expect(state.settings.legacyDestination).toBeDefined();
    await control.clearAzureConnectionString();
    expect(state.settings.legacyDestination).toBeUndefined();
    expect(JSON.stringify(state.settings)).not.toContain('InstrumentationKey');
  });

  it('turns off and removes local data', async () => {
    state.settings = { ...state.settings, installId: 'x' };
    setEntry('azure', { enabled: true });
    setEntry('otlp', { enabled: true });
    await control.deleteLocalData();
    expect(entries().some((d) => d.enabled)).toBe(false);
    // disableTelemetry({ deleteLocalData }) removes the local record's salt before restarting the recorder (#2920).
    expect(state.calls).toEqual(['disable']);
  });

  it('sends the test event to one destination and explains its failures', async () => {
    state.running = true;
    state.active = ['otlp'];
    expect(await control.sendTest('otlp')).toMatchObject({ ok: false, httpStatus: 404, message: expect.stringMatching(/base path/) });
    // A destination that isn't exporting can't be tested.
    expect(await control.sendTest('azure')).toMatchObject({ ok: false, message: expect.stringMatching(/Turn this destination on/) });
    expect(control.describeTestFailure({ signal: 'logs', ok: false, at: 0, httpStatus: 403 }, 'azure')).toMatch(/Local authentication/);
    expect(control.describeTestFailure({ signal: 'logs', ok: false, at: 0, httpStatus: 415 }, 'otlp')).toMatch(/JSON/);
    expect(control.describeTestFailure({ signal: 'logs', ok: false, at: 0, errorCode: 'ENOTFOUND' }, 'otlp')).toMatch(/resolve/);
    state.running = false;
    expect(await control.sendTest('otlp')).toMatchObject({ ok: false, message: expect.stringMatching(/Turn this destination on/) });
  });
});

describe('Framebriar destination follows Feedback', () => {
  const FB_HOST = 'framebriar.example.net';
  const fbExport = (sessionId: string) => ({
    host: FB_HOST,
    options: (signal: string) => ({ url: `https://${FB_HOST}/api/v1/otlp/v1/${signal}`, headers: async () => ({ authorization: 'Bearer t' }) }),
    sessionId,
  });
  let current: ReturnType<typeof fbExport> | null = null;
  const connect = (sessionId = 's-abc') => { current = fbExport(sessionId); };
  const disconnect = () => { current = null; };
  type FbEntry = Entry & { framebriar?: { userOff: boolean } };
  const fbEntry = () => entry('framebriar') as FbEntry;
  const fbStatus = async () => (await control.getStatus()).destinations.find((d) => d.id === 'framebriar')!;

  beforeEach(() => {
    current = null;
    setFramebriarTelemetrySource(() => current);
  });

  async function exportOnWithAzure() {
    await control.saveAzureConnectionString(CS);
    await control.setEnabled('azure', true, { consent: true, host: HOST });
  }
  /** Feedback connected and Framebriar confirmed through the Share prompt. */
  async function shared() {
    await exportOnWithAzure();
    connect();
    await control.syncFramebriarDestination();
    expect(await control.setEnabled('framebriar', true, { host: FB_HOST })).toMatchObject({ ok: true });
    expect(state.active).toEqual(['azure', 'framebriar']);
    state.calls = [];
  }

  it('follows Feedback the same way in a stable build: the migration, not a gate, holds old setups back', async () => {
    (app as { isPackaged: boolean }).isPackaged = true;
    try {
      await shared();
      disconnect();
      await control.syncFramebriarDestination();
      expect(fbEntry().enabled).toBe(false);
      connect('s-later');
      await control.syncFramebriarDestination();
      expect(fbEntry().enabled).toBe(true);
    } finally {
      (app as { isPackaged: boolean }).isPackaged = false;
    }
  });

  it('defaults to off with the "User activity and errors" filter', () => {
    expect(fbEntry()).toMatchObject({ enabled: false, preset: 'user_activity', framebriar: { userOff: false } });
  });

  it('stays off when Feedback connects with an unconfirmed host; Share confirms it with one restart', async () => {
    await exportOnWithAzure();
    connect();
    state.calls = [];
    notifyFramebriarConnectionChanged();
    await control.syncFramebriarDestination();
    expect(fbEntry().enabled).toBe(false);
    expect(state.calls).toEqual([]);
    expect(await control.setEnabled('framebriar', true)).toMatchObject({
      ok: false, needs: ['destination'], host: FB_HOST, hosts: [HOST, FB_HOST],
    });
    expect(fbEntry().enabled).toBe(false);
    expect(await control.setEnabled('framebriar', true, { host: FB_HOST })).toMatchObject({ ok: true });
    expect(fbEntry()).toMatchObject({ enabled: true, confirmedHost: FB_HOST });
    expect(state.calls).toEqual(['restart:keep']);
  });

  it('a confirmed host is not asked about again', async () => {
    await exportOnWithAzure();
    setEntry('framebriar', { confirmedHost: FB_HOST });
    connect();
    expect(await control.setEnabled('framebriar', true)).toMatchObject({ ok: true });
  });

  it('"Not now" records Off without restarting, sticks, and shows in status', async () => {
    await exportOnWithAzure();
    connect();
    state.calls = [];
    await control.setEnabled('framebriar', false);
    expect(state.calls).toEqual([]);
    expect(fbEntry()).toMatchObject({ enabled: false, framebriar: { userOff: true } });
    expect(await fbStatus()).toMatchObject({ userOff: true });
    setEntry('framebriar', { confirmedHost: FB_HOST });
    await control.syncFramebriarDestination();
    expect(fbEntry().enabled).toBe(false);
    expect(state.active).toEqual(['azure']);
  });

  it('after Share, Disconnect takes it out of the runtime at once, and reconnecting brings it back', async () => {
    await shared();
    disconnect();
    await control.syncFramebriarDestination();
    expect(fbEntry()).toMatchObject({ enabled: false, framebriar: { userOff: false } });
    expect(state.active).toEqual(['azure']);
    expect(state.calls).toEqual(['restart:keep']);
    connect();
    await control.syncFramebriarDestination();
    expect(state.active).toEqual(['azure', 'framebriar']);
    expect(state.calls).toEqual(['restart:keep', 'restart:keep']);
  });

  it('after Share, Feedback off and on rebinds the exporter to the new session', async () => {
    await shared();
    connect('s-new');
    await control.syncFramebriarDestination();
    expect(state.calls).toEqual(['restart:keep']);
    expect(state.active).toContain('framebriar');
    // Already bound: another notification doesn't restart again.
    await control.syncFramebriarDestination();
    expect(state.calls).toEqual(['restart:keep']);
  });

  it('after Share, turning Azure off leaves it exporting on its own (#2097)', async () => {
    await shared();
    await control.setEnabled('azure', false);
    expect(fbEntry()).toMatchObject({ enabled: true, framebriar: { userOff: false } });
    expect(state.active).toEqual(['framebriar']);
    expect(state.calls).not.toContain('disable');
    expect(state.running).toBe(true);
  });

  it('clearing the Azure connection string leaves it on (#2097)', async () => {
    await shared();
    await control.clearAzureConnectionString();
    expect(fbEntry().enabled).toBe(true);
    expect(state.active).toEqual(['framebriar']);
  });

  it('clearing the OTLP config leaves it on (#2097)', async () => {
    await control.saveOtlpConfig({ endpoint: 'https://otel.example.com', headers: [] });
    await control.setEnabled('otlp', true, { consent: true, host: 'otel.example.com' });
    connect();
    await control.setEnabled('framebriar', true, { host: FB_HOST });
    expect(state.active).toEqual(['otlp', 'framebriar']);
    await control.clearOtlpConfig();
    expect(fbEntry().enabled).toBe(true);
    expect(state.active).toEqual(['framebriar']);
  });

  it('follows Feedback automatically once its host is confirmed', async () => {
    await exportOnWithAzure();
    setEntry('framebriar', { confirmedHost: FB_HOST });
    connect();
    await control.syncFramebriarDestination();
    expect(fbEntry().enabled).toBe(true);
    expect(state.active).toContain('framebriar');
    disconnect();
    await control.syncFramebriarDestination();
    expect(fbEntry().enabled).toBe(false);
    expect(state.active).toEqual(['azure']);
  });

  it('never follows a host that changed since it was confirmed', async () => {
    await exportOnWithAzure();
    setEntry('framebriar', { confirmedHost: 'old.example.net' });
    connect();
    await control.syncFramebriarDestination();
    expect(fbEntry().enabled).toBe(false);
    expect(state.active).toEqual(['azure']);
  });

  it('names Framebriar in the consent for export, and confirms it only when the dialog named it', async () => {
    connect();
    await control.saveAzureConnectionString(CS);
    const ask = await control.setEnabled('azure', true);
    expect(ask).toMatchObject({ ok: false, needs: ['consent', 'destination'], hosts: [HOST, FB_HOST], followHost: FB_HOST });
    state.calls = [];
    await control.setEnabled('azure', true, { consent: true, host: HOST, followHost: FB_HOST });
    expect(fbEntry()).toMatchObject({ enabled: true, confirmedHost: FB_HOST });
    expect(state.active).toEqual(['azure', 'framebriar']);
    // One start, not a start and a restart.
    expect(state.calls).toEqual(['enable']);
  });

  it('does not confirm a Framebriar host the dialog never showed (it connected while the dialog was open)', async () => {
    await control.saveAzureConnectionString(CS);
    const ask = await control.setEnabled('azure', true);
    expect(ask).toMatchObject({ needs: ['consent', 'destination'], hosts: [HOST] });
    expect('followHost' in ask && ask.followHost).toBeFalsy();
    connect();
    // The dialog's ack names only Azure: ask again, now listing Framebriar.
    expect(await control.setEnabled('azure', true, { consent: true, host: HOST })).toMatchObject({
      ok: false, needs: ['destination'], hosts: [HOST, FB_HOST], followHost: FB_HOST,
    });
    expect(entry('azure').enabled).toBe(false);
    expect(fbEntry().confirmedHost).toBeUndefined();
  });

  it('asks again when turning another destination on would bring an unconfirmed Framebriar along', async () => {
    await exportOnWithAzure();
    await control.setEnabled('azure', false);
    connect();
    expect(await control.setEnabled('azure', true)).toMatchObject({ ok: false, needs: ['destination'], hosts: [HOST, FB_HOST], followHost: FB_HOST });
  });

  it('works with no other destination on, after consent and its host are confirmed (#2097)', async () => {
    connect();
    // Asks for consent and names only its own host.
    expect(await control.setEnabled('framebriar', true)).toMatchObject({
      ok: false, needs: ['consent', 'destination'], host: FB_HOST, hosts: [FB_HOST],
    });
    expect(fbEntry().enabled).toBe(false);
    expect(await control.setEnabled('framebriar', true, { consent: true, host: FB_HOST })).toMatchObject({ ok: true });
    expect(fbEntry()).toMatchObject({ enabled: true, confirmedHost: FB_HOST });
    expect(state.active).toEqual(['framebriar']);
    expect(state.calls).toEqual(['enable']);
  });

  it('its consent is the same record as the main dialog\'s: Azure later asks only for its host (#2097)', async () => {
    connect();
    await control.setEnabled('framebriar', true, { consent: true, host: FB_HOST });
    expect(state.settings.consentVersion).toBeGreaterThanOrEqual(1);
    await control.saveAzureConnectionString(CS);
    expect(await control.setEnabled('azure', true)).toMatchObject({ ok: false, needs: ['destination'] });
    // A consent version bump (what we collect widened) stops it until the user consents again.
    state.settings.consentVersion = 0;
    await control.syncFramebriarDestination();
    expect(fbEntry().enabled).toBe(false);
    expect(state.running).toBe(false);
  });

  it('stays off after an update for someone who shared alongside Azure and later turned Azure off (#2097)', async () => {
    // The exact pre-#2097 state: confirmed through the Azure dialog, Azure since turned off,
    // the developer destination derived off but never switched off by the user.
    state.settings.consentVersion = 1;
    setEntry('azure', { enabled: false, confirmedHost: HOST });
    setEntry('framebriar', { enabled: false, confirmedHost: FB_HOST, framebriar: { userOff: false } });
    state.settings = migrateTelemetrySettings({ ...state.settings, developerRule: undefined } as never);
    connect();
    await control.syncFramebriarDestination();
    expect(fbEntry()).toMatchObject({ enabled: false, framebriar: { userOff: true } });
    expect(state.calls).toEqual([]);
  });

  it('Delete local data keeps it off when Feedback reconnects (#2097)', async () => {
    await shared();
    await control.deleteLocalData();
    disconnect();
    await control.syncFramebriarDestination();
    connect();
    await control.syncFramebriarDestination();
    expect(fbEntry()).toMatchObject({ enabled: false, framebriar: { userOff: true } });
    expect(state.active).toEqual([]);
  });

  it('still needs consent: a confirmed host alone does not start it (#2097)', async () => {
    connect();
    setEntry('framebriar', { confirmedHost: FB_HOST });
    await control.syncFramebriarDestination();
    expect(fbEntry().enabled).toBe(false);
    expect(state.calls).toEqual([]);
  });

  it('explains what to do when Feedback is not connected', async () => {
    await exportOnWithAzure();
    expect(await control.setEnabled('framebriar', true)).toMatchObject({ ok: false, reason: 'not_configured', message: 'Connect Feedback in Settings, Feedback first.' });
    expect(await fbStatus()).toMatchObject({ label: 'Clubhouse developer', configured: false, enabled: false, userOff: false });
  });

  it('joins a running export when Feedback connects late, only for the confirmed host', async () => {
    await exportOnWithAzure();
    setEntry('framebriar', { enabled: true, confirmedHost: FB_HOST });
    state.calls = [];
    connect();
    await control.syncFramebriarDestination();
    expect(state.calls).toEqual(['restart:keep']);
    expect(state.active).toEqual(['azure', 'framebriar']);
    await control.syncFramebriarDestination();
    expect(state.calls).toEqual(['restart:keep']);
  });
});

describe('commit-time preconditions (#4665)', () => {
  it('aborts telemetry control writes with zero state mutation when precondition fails', async () => {
    const revoked = new Error('revoked_at_commit');
    const failing = { prepare: async () => {}, check: () => { throw revoked; } };
    state.settings.exportSuspended = 'flag_unreadable';
    const snapshot = JSON.stringify(state.settings);

    await expect(control.setFilter('azure', 'detailed', 'user_activity', failing)).rejects.toBe(revoked);
    await expect(control.setAdvanced({ sampleRate: 0.25 }, failing)).rejects.toBe(revoked);
    await expect(control.resetInstallId(failing)).rejects.toBe(revoked);
    await expect(control.deleteLocalData(failing)).rejects.toBe(revoked);
    await expect(control.resumeExport({ optIn: failing, isPreconditionError: (e) => e === revoked })).rejects.toBe(revoked);
    await expect(control.clearOfflineQueue(() => { throw revoked; })).rejects.toBe(revoked);
    const failingPair = { secret: { check: () => { throw revoked; } }, settings: failing };
    await expect(control.saveAzureConnectionString(CS, undefined, failingPair)).rejects.toBe(revoked);
    await expect(control.clearAzureConnectionString(failingPair)).rejects.toBe(revoked);
    await expect(control.saveOtlpConfig({ endpoint: 'https://otlp.example.com', headers: [] }, undefined, failingPair)).rejects.toBe(revoked);
    await expect(control.clearOtlpConfig(failingPair)).rejects.toBe(revoked);
    expect(JSON.stringify(state.settings)).toBe(snapshot);
    expect(state.secrets).toEqual({});
  });

  it('does not persist weakStorageAccepted when saveOtlpConfig still requires destination host confirmation (#4665)', async () => {
    setFramebriarTelemetrySource(null);
    state.settings = { ...state.settings, consentVersion: 1 };
    await control.saveOtlpConfig({ endpoint: 'https://otlp.example.com', headers: [] });
    expect(await control.setEnabled('otlp', true, { host: 'otlp.example.com' })).toMatchObject({ ok: true });
    state.storage = 'weak';

    const needsHost = await control.saveOtlpConfig(
      { endpoint: 'https://other.example.net', headers: [{ name: 'x-api-key', value: 'placeholder' }] },
      { weakStorage: true },
    );
    expect(needsHost).toMatchObject({ ok: false, reason: 'needs_confirmation', needs: ['destination'], host: 'other.example.net' });
    expect(state.settings.weakStorageAccepted).not.toBe(true);
    expect(state.secrets.otlpHeaders).toBeUndefined();
  });

  it('returns weak_storage and destination together in one needs_confirmation so a single retry succeeds (#4665)', async () => {
    setFramebriarTelemetrySource(null);
    state.settings = { ...state.settings, consentVersion: 1 };

    // Azure: active destination changes host while storage is weak and unaccepted.
    await control.saveAzureConnectionString(CS);
    expect(await control.setEnabled('azure', true, { host: HOST })).toMatchObject({ ok: true });
    state.storage = 'weak';
    const nextAzureHost = 'eastus2-1.in.applicationinsights.azure.com';
    const nextAzureCs = `InstrumentationKey=00000000-0000-4000-8000-000000009999;IngestionEndpoint=https://${nextAzureHost}/`;

    const azureFirst = await control.saveAzureConnectionString(nextAzureCs);
    expect(azureFirst).toMatchObject({
      ok: false,
      reason: 'needs_confirmation',
      needs: ['weak_storage', 'destination'],
      host: nextAzureHost,
      hosts: [nextAzureHost],
    });
    expect(state.settings.weakStorageAccepted).not.toBe(true);
    expect(state.secrets.connectionString).toBe(CS);

    const azureRetry = await control.saveAzureConnectionString(nextAzureCs, { weakStorage: true, host: nextAzureHost });
    expect(azureRetry).toMatchObject({ ok: true });
    expect(state.settings.weakStorageAccepted).toBe(true);
    expect(entry('azure').confirmedHost).toBe(nextAzureHost);
    expect(state.secrets.connectionString).toBe(nextAzureCs);

    // OTLP: reset weakStorageAccepted, active OTLP changes host with header secrets.
    state.settings = { ...state.settings, weakStorageAccepted: false };
    state.storage = 'available';
    await control.saveOtlpConfig({ endpoint: 'https://otlp.example.com', headers: [] });
    expect(await control.setEnabled('otlp', true, { host: 'otlp.example.com' })).toMatchObject({ ok: true });
    state.storage = 'weak';

    const otlpFirst = await control.saveOtlpConfig({
      endpoint: 'https://other.example.net',
      headers: [{ name: 'x-api-key', value: 'placeholder' }],
    });
    expect(otlpFirst).toMatchObject({
      ok: false,
      reason: 'needs_confirmation',
      needs: ['weak_storage', 'destination'],
      host: 'other.example.net',
      hosts: ['other.example.net'],
    });
    expect(state.settings.weakStorageAccepted).not.toBe(true);
    expect(state.secrets.otlpHeaders).toBeUndefined();

    const otlpRetry = await control.saveOtlpConfig(
      { endpoint: 'https://other.example.net', headers: [{ name: 'x-api-key', value: 'placeholder' }] },
      { weakStorage: true, host: 'other.example.net' },
    );
    expect(otlpRetry).toMatchObject({ ok: true });
    expect(state.settings.weakStorageAccepted).toBe(true);
    expect(entry('otlp').confirmedHost).toBe('other.example.net');
    expect(state.secrets.otlpHeaders).toEqual({ 'x-api-key': 'placeholder' });
  });
});

describe('start() host guard', () => {
  it('refuses an unconfirmed or changed host, but adopts a lone destination from before hosts were recorded', async () => {
    const { checkConfirmedHost } = await vi.importActual<typeof import('./bootstrap')>('./bootstrap');
    expect(checkConfirmedHost('a.example', 'a.example', 2)).toBe('ok');
    expect(checkConfirmedHost(undefined, 'a.example', 1)).toBe('adopt');
    expect(checkConfirmedHost(undefined, 'a.example', 2)).toBe('refuse');
    expect(checkConfirmedHost('old.example', 'a.example', 1)).toBe('refuse');
  });
});
