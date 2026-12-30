import { holdSettingsPublication } from '../../../test/hold-settings-publication';
import * as themeService from './theme-service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
const state = vi.hoisted(() => ({ directory: '', safeMode: false, preview: false as boolean | undefined, useSavedPreview: false, providers: ['claude-code', 'codex-cli', 'copilot-cli'] as string[] }));
vi.mock('../orchestrators', () => ({ getProvider: (id: string) => (state.providers.includes(id) ? { id } : undefined) }));
vi.mock('fs', async (original) => {
  const actual = await original<typeof import('fs')>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});
vi.mock('electron', () => ({
  app: { getPath: () => state.directory, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  nativeTheme: { shouldUseDarkColors: true },
}));
vi.mock('./annex-app-events', () => ({ broadcastThemeChanged: vi.fn() }));
vi.mock('./auto-update-service', () => ({
  saveSettings: vi.fn(async (...args: Parameters<typeof import('./update-settings')['saveSettings']>) => (await import('./update-settings')).saveSettings(...args)),
  startPeriodicChecks: vi.fn(), stopPeriodicChecks: vi.fn(),
}));
vi.mock('./preview-eligible', () => ({
  isPreviewEligible: () => state.useSavedPreview ? updates.readPreviewChannelForEligibility() === true : state.preview,
  readPreviewEligibility: () => state.useSavedPreview ? updates.readPreviewChannelForEligibility() : state.preview,
}));
vi.mock('../telemetry/settings', () => ({ getTelemetrySettings: () => ({ destinations: [], consentVersion: 0 }) }));
vi.mock('../telemetry/control', () => ({ setEnabled: vi.fn() }));
vi.mock('./safe-mode', () => ({ isSafeModeActive: () => state.safeMode }));
vi.mock('../telemetry/feature-events', () => ({ settingsChanged: vi.fn() }));
vi.mock('../telemetry/facade', () => ({ tel: { count: vi.fn(), event: vi.fn() } }));
vi.mock('../ipc/app-handlers', () => ({ runExperimentalSettingsFollowUps: vi.fn(async () => undefined) }));
import { resetAllSettingsStoresForTests } from './settings-store';
import { getStoredSettings, saveSettings as saveExperimentalSettings, setStoredFlag } from './experimental-settings';
import { patchRemoteAppSettings, readRemoteAppSettings, remoteAppSettingsFence, remoteAppSettingsReply, RemoteAppSettingsError } from './remote-app-settings';
import * as annexSettings from './annex-settings';
import * as settingsStore from './settings-store';
import { createAnnexSettingsWriteQueue } from './annex-settings-write-queue';
import { setRemoteAnnexSettingsHost, setRemoteAppRestartHost } from './remote-app-settings-host';
import { setEnabled } from '../telemetry/control';
import * as updater from './auto-update-service';
import * as updates from './update-settings';
import { settingsChanged } from '../telemetry/feature-events';
import type { RemoteAppSettingKey } from '../../shared/remote-app-settings';
const file = () => path.join(state.directory, 'experimental-settings.json');
const patch = (revision: string, enabled = false) => ({ version: 1, expectedRevision: revision, richChatContent: enabled });
beforeEach(() => { state.directory = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-app-settings-')); state.safeMode = false; state.preview = false; state.useSavedPreview = false; state.providers = ['claude-code', 'codex-cli', 'copilot-cli']; resetAllSettingsStoresForTests(); vi.clearAllMocks(); vi.mocked(setEnabled).mockReset(); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(state.directory, { recursive: true, force: true }); });

describe('human remote app settings, temporary settings only', () => {
  it('reports unavailable eligibility without enabling saved preview flags or blocking graduated flags', () => {
    state.preview = undefined;
    fs.writeFileSync(file(), '{"goobers":true,"richChatContent":true}');
    const before = fs.readFileSync(file(), 'utf8'), view = readRemoteAppSettings();
    expect(view.catalog!.find(row => row.key === 'experimental.goobers')).toMatchObject({
      stored: true, effective: false, writable: false, source: 'unreadable', reason: 'Preview eligibility evidence is unavailable on this host.',
    });
    expect(view.richChatContent).toEqual({ stored: true, effective: true, source: 'saved' });
    expect(fs.readFileSync(file(), 'utf8')).toBe(before);
  });
  it('projects only the allowed flag with saved/effective values and reports active safe mode', () => {
    fs.writeFileSync(file(), JSON.stringify({ richChatContent: false, privateFutureFlag: true }));
    state.safeMode = true;
    const view = readRemoteAppSettings();
    expect(view.richChatContent).toEqual({ stored: false, effective: false, source: 'saved' });
    expect(view.startup.safeMode).toBe(true);
    expect(JSON.stringify(view)).not.toContain('privateFutureFlag');
  });
  it('preserves unrelated flags and uses the same effective reader as the host phone routes', async () => {
    fs.writeFileSync(file(), JSON.stringify({ other: true, richChatContent: true }));
    const view = await patchRemoteAppSettings(patch(readRemoteAppSettings().revision), () => {});
    expect(view.richChatContent).toEqual({ stored: false, effective: false, source: 'saved' });
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({ other: true, richChatContent: false });
  });
  it('preserves fresh persisted unrelated values and deletions even when the effective cache was warmed earlier', async () => {
    fs.writeFileSync(file(), '{"richChatContent":true,"other":true,"removed":true}');
    readRemoteAppSettings();
    fs.writeFileSync(file(), '{"richChatContent":true,"other":false}');
    const current = readRemoteAppSettings();
    await patchRemoteAppSettings(patch(current.revision), () => {});
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({ richChatContent: false, other: false });
  });
  it('keeps the existing local migration when a reviewed write starts from persisted legacy flags', async () => {
    fs.writeFileSync(file(), '{"richChatContent":true,"structuredMode":true}');
    await patchRemoteAppSettings(patch(readRemoteAppSettings().revision), () => {});
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({ richChatContent: false, structuredModeRemovedNotice: true });
  });
  it('creates a missing flag without guessing an unreadable saved value', async () => {
    const before = readRemoteAppSettings();
    expect(before.richChatContent).toEqual({ stored: null, effective: true, source: 'default' });
    expect((await patchRemoteAppSettings(patch(before.revision), () => {})).richChatContent.stored).toBe(false);
  });
  it.each(['{bad json', '{"richChatContent":"invalid"}'])('fails closed on unreadable persisted state %s', async (raw) => {
    fs.writeFileSync(file(), raw);
    expect(readRemoteAppSettings().richChatContent.source).toBe('unreadable');
    await expect(patchRemoteAppSettings(patch(readRemoteAppSettings().revision), () => {})).rejects.toMatchObject({ code: 'settings_unreadable' });
    expect(fs.readFileSync(file(), 'utf8')).toBe(raw);
  });
  it('serializes competing writes and rejects a stale reviewed revision', async () => {
    fs.writeFileSync(file(), '{"richChatContent":true}');
    const revision = readRemoteAppSettings().revision;
    const outcomes = await Promise.allSettled([
      patchRemoteAppSettings(patch(revision), () => {}), patchRemoteAppSettings(patch(revision, true), () => {}),
    ]);
    expect(outcomes.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.find((item) => item.status === 'rejected')).toMatchObject({ reason: { code: 'settings_changed' } });
    expect(JSON.parse(fs.readFileSync(file(), 'utf8')).richChatContent).toBe(false);
  });
  it('rejects a queued unchanged-value write after a local settings change commits', async () => {
    fs.writeFileSync(file(), '{"richChatContent":true,"other":true}');
    const revision = readRemoteAppSettings().revision;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const local = setStoredFlag('other', false, { prepare: async () => { await gate; }, check: () => {} });
    const remote = patchRemoteAppSettings(patch(revision, true), () => {});
    const rejected = expect(remote).rejects.toMatchObject({ code: 'settings_changed' });
    release(); await local; await rejected;
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({ richChatContent: true, other: false });
  });
  it('keeps a concurrent unrelated flag when gradients are saved or refused', async () => {
    fs.writeFileSync(file(), '{"themeGradients":true,"other":true}');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const other = setStoredFlag('other', false, { prepare: () => gate, check: () => {} });
    const gradients = setStoredFlag('themeGradients', false);
    release();
    await Promise.all([other, gradients]);
    expect(getStoredSettings()).toEqual({ themeGradients: false, other: false });

    vi.spyOn(fs.promises, 'open').mockRejectedValueOnce(new Error('disk full'));
    await expect(setStoredFlag('themeGradients', true)).rejects.toThrow('disk full');
    expect(getStoredSettings()).toEqual({ themeGradients: false, other: false });
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({ themeGradients: false, other: false });
  });
  it.each(['Display', 'Annex'] as const)('keeps the %s gradient commit when a stale debug save queues behind it', async (source) => {
    state.preview = true;
    fs.writeFileSync(file(), '{"themeGradients":true,"dispatcherDebug":false,"telemetry":false}');
    const writeGradient = (on: boolean) => source === 'Display'
      ? setStoredFlag('themeGradients', on)
      : patchRemoteAppSettings({
        version: 1, key: 'experimental.themeGradients', value: on,
        expectedRevision: readRemoteAppSettings().catalog!.find(row => row.key === 'experimental.themeGradients')!.revision,
      }, () => {});
    const debugSnapshot = getStoredSettings();
    const open = fs.promises.open.bind(fs.promises);
    let release!: () => void;
    let reached!: () => void;
    const staged = new Promise<void>((resolve) => { reached = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const sync = handle.sync.bind(handle);
      vi.spyOn(handle, 'sync').mockImplementationOnce(async () => { await sync(); reached(); await gate; });
      return handle;
    });
    const gradient = writeGradient(false);
    await Promise.race([staged, gradient]);
    const gradientsDuringWrite = getStoredSettings().themeGradients;
    const debug = saveExperimentalSettings({ ...debugSnapshot, dispatcherDebug: true }, { preserveThemeGradients: true });
    release();
    // Drain both writes before the test can tear down their shared settings directory.
    const results = await Promise.allSettled([gradient, debug]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    expect(gradientsDuringWrite).toBe(true);
    expect(getStoredSettings()).toEqual({ themeGradients: false, dispatcherDebug: true, telemetry: false });

    vi.spyOn(fs.promises, 'open').mockRejectedValueOnce(new Error('disk full'));
    await expect(writeGradient(true)).rejects.toThrow();
    vi.spyOn(fs.promises, 'open').mockRejectedValueOnce(new Error('disk full'));
    await expect(saveExperimentalSettings({ ...debugSnapshot, dispatcherDebug: false }, { preserveThemeGradients: true })).rejects.toThrow('disk full');
    expect(getStoredSettings()).toEqual({ themeGradients: false, dispatcherDebug: true, telemetry: false });
    await saveExperimentalSettings({ ...debugSnapshot, dispatcherDebug: false }, { preserveThemeGradients: true });
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({ themeGradients: false, dispatcherDebug: false, telemetry: false });
  });
  it.each(['richChatContent', 'themeGradients'] as const)('does not commit %s when the original pairing/request retires during file IO', async (field) => {
    const filename = file();
    const original = JSON.stringify({ [field]: true });
    fs.writeFileSync(filename, original);
    const settings = readRemoteAppSettings();
    const input = field === 'richChatContent' ? patch(settings.revision) : {
      version: 1, key: 'experimental.themeGradients', value: false,
      expectedRevision: settings.catalog!.find(row => row.key === 'experimental.themeGradients')!.revision,
    };
    let live = true;
    const isLive = vi.fn(() => live);
    const open = fs.promises.open.bind(fs.promises);
    const stagePrefix = path.join(path.dirname(filename), `.${path.basename(filename)}.tmp-`);
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]).startsWith(stagePrefix)) {
        const sync = handle.sync.bind(handle);
        vi.spyOn(handle, 'sync').mockImplementationOnce(async () => { await sync(); live = false; });
      }
      return handle;
    });
    const rename = vi.spyOn(fs.promises, 'rename');
    await expect(patchRemoteAppSettings(input, () => {
      if (!isLive()) throw new RemoteAppSettingsError('authorization_changed');
    })).rejects.toMatchObject({ code: 'authorization_changed' });
    expect(isLive).toHaveLastReturnedWith(false);
    expect(rename).not.toHaveBeenCalledWith(expect.anything(), filename);
    expect(fs.readFileSync(filename, 'utf8')).toBe(original);
    expect(getStoredSettings()[field]).toBe(true);
  });
  it('binds a temporary pairing generation even when identity/certificate remain the same', async () => {
    fs.writeFileSync(file(), '{"richChatContent":true}');
    const revision = readRemoteAppSettings().revision;
    let pairedAt = 'original-session';
    const check = remoteAppSettingsFence(() => JSON.stringify({ fingerprint: 'same-host', pin: 'same-cert', pairedAt }), () => true);
    const open = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const sync = handle.sync.bind(handle);
      vi.spyOn(handle, 'sync').mockImplementationOnce(async () => { await sync(); pairedAt = 'replacement-session'; });
      return handle;
    });
    await expect(patchRemoteAppSettings(patch(revision), check)).rejects.toMatchObject({ code: 'authorization_changed' });
    expect(fs.readFileSync(file(), 'utf8')).toBe('{"richChatContent":true}');
  });
  it('keeps two-argument local setters compatible', async () => {
    await setStoredFlag('unrelatedLocalFlag', true);
    expect(getStoredSettings().unrelatedLocalFlag).toBe(true);
  });
});

describe('selected computer settings catalog (#4005 N1)', () => {
  const row = (key: RemoteAppSettingKey) => readRemoteAppSettings().catalog!.find((setting) => setting.key === key)!;
  const edit = (key: RemoteAppSettingKey, value: string | boolean) => ({ version: 1, key, value, expectedRevision: row(key).revision });
  it('offers the local composite Annex switch and applies the exact local on/off changes', async () => {
    setRemoteAnnexSettingsHost({ save: createAnnexSettingsWriteQueue({ read: annexSettings.getSettings, save: annexSettings.saveSettings, apply: vi.fn() }).save, reset: vi.fn() });
    const annexFile = path.join(state.directory, 'annex-settings.json');
    fs.writeFileSync(annexFile, JSON.stringify({ enableServer: false, enableClient: true, networkEnabled: false, autoReconnect: false }));
    expect(row('annex.on').effective).toBe(true);
    const keys = readRemoteAppSettings().catalog!.map((setting) => setting.key);
    for (const old of ['annex.enableServer', 'annex.enableClient', 'annex.networkEnabled', 'annex.autoReconnect']) expect(keys).not.toContain(old);
    await patchRemoteAppSettings(edit('annex.on', false), () => {});
    expect(JSON.parse(fs.readFileSync(annexFile, 'utf8'))).toMatchObject({ enableServer: false, enableClient: false, networkEnabled: false, autoReconnect: false });
    await patchRemoteAppSettings(edit('annex.on', true), () => {});
    expect(JSON.parse(fs.readFileSync(annexFile, 'utf8'))).toMatchObject({ enableServer: true, enableClient: true, networkEnabled: true, autoReconnect: false });
    await patchRemoteAppSettings(edit('annex.on', false), () => {});
    expect(JSON.parse(fs.readFileSync(annexFile, 'utf8'))).toMatchObject({ enableServer: false, enableClient: false, networkEnabled: true, autoReconnect: false });
  });
  it('exposes only locally offered flags, preserves host build eligibility and refuses arbitrary controls', async () => {
    const preview = row('experimental.goobers');
    expect(preview.writable).toBe(false);
    await expect(patchRemoteAppSettings(edit('experimental.goobers', true), () => {})).rejects.toMatchObject({ code: 'setting_unavailable' });
    state.preview = true;
    expect(row('experimental.goobers').writable).toBe(true);
    await patchRemoteAppSettings(edit('experimental.goobers', true), () => {});
    expect(row('experimental.goobers').stored).toBe(true);
    await expect(patchRemoteAppSettings({ ...edit('experimental.chat', true), key: 'experimental.telemetry' }, () => {})).rejects.toMatchObject({ code: 'invalid_settings' });
  });
  it('applies an Annex key with local runtime effects, preserving fresh unrelated primary values', async () => {
    const apply = vi.fn();
    setRemoteAnnexSettingsHost({ save: createAnnexSettingsWriteQueue({ read: annexSettings.getSettings, save: annexSettings.saveSettings, apply }).save, reset: vi.fn() });
    const annexFile = path.join(state.directory, 'annex-settings.json');
    fs.writeFileSync(annexFile, JSON.stringify({ enableServer: false, enableClient: false, alias: 'old', acceptHandoffs: false }));
    readRemoteAppSettings();
    fs.writeFileSync(annexFile, JSON.stringify({ enableServer: false, enableClient: false, alias: 'new', acceptHandoffs: false }));
    await patchRemoteAppSettings(edit('annex.on', true), () => {});
    expect(JSON.parse(fs.readFileSync(annexFile, 'utf8'))).toMatchObject({ alias: 'new', enableServer: true, enableClient: true, networkEnabled: true, acceptHandoffs: false });
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ alias: 'new', enableClient: true }), expect.objectContaining({ enableClient: false }));
  });
  it('rejects a concurrent Annex write at the final commit and never applies runtime effects', async () => {
    const apply = vi.fn();
    setRemoteAnnexSettingsHost({ save: createAnnexSettingsWriteQueue({ read: annexSettings.getSettings, save: annexSettings.saveSettings, apply }).save, reset: vi.fn() });
    const one = edit('annex.on', true);
    const two = edit('annex.acceptHandoffs', false);
    const results = await Promise.allSettled([patchRemoteAppSettings(one, () => {}), patchRemoteAppSettings(two, () => {})]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'settings_changed' } });
    expect(apply).toHaveBeenCalledOnce();
  });
  it('fences reset and plain restart, and invokes the same local host actions once', async () => {
    const reset = vi.fn(async (condition) => { condition.check(); });
    const restart = vi.fn(async () => {});
    setRemoteAnnexSettingsHost({ save: createAnnexSettingsWriteQueue({ read: annexSettings.getSettings, save: annexSettings.saveSettings, apply: vi.fn() }).save, reset });
    setRemoteAppRestartHost(restart);
    const resetPatch = edit('annex.reset', true);
    await patchRemoteAppSettings(resetPatch, () => {});
    expect(reset).toHaveBeenCalledOnce();
    const restartPatch = edit('app.restart', true);
    await expect(patchRemoteAppSettings(restartPatch, () => { throw new RemoteAppSettingsError('authorization_changed'); })).rejects.toMatchObject({ code: 'authorization_changed' });
    expect(restart).not.toHaveBeenCalled();
    await patchRemoteAppSettings(restartPatch, () => {});
    expect(restart).toHaveBeenCalledOnce();
  });
  it('delegates remote consent to the exact local telemetry control without inventing consent', async () => {
    vi.mocked(setEnabled).mockResolvedValue({ ok: false, reason: 'needs_confirmation', needs: ['consent', 'destination'], host: 'collector.example', hosts: ['collector.example'], status: {} as never });
    const request = edit('telemetry.otlp.enabled', true);
    const result = await patchRemoteAppSettings(request, () => {});
    expect(setEnabled).toHaveBeenCalledWith('otlp', true, undefined, expect.objectContaining({ settings: expect.objectContaining({ check: expect.any(Function) }), optIn: expect.any(Object) }));
    expect(result.result).toMatchObject({ status: 'needs_confirmation', host: 'collector.example', needs: ['consent', 'destination'] });
    const ack = { consent: true, host: 'collector.example' };
    await patchRemoteAppSettings({ ...request, acknowledgements: ack }, () => {});
    expect(vi.mocked(setEnabled).mock.calls.at(-1)?.[2]).toEqual(ack);
  });
  it('binds telemetry consent to the configured secrets as well as the settings revision', async () => {
    const request = edit('telemetry.azure.enabled', true);
    fs.writeFileSync(path.join(state.directory, 'telemetry-secret.bin'), 'changed encrypted recipient');
    await expect(patchRemoteAppSettings(request, () => {})).rejects.toMatchObject({ code: 'settings_changed' });
    expect(setEnabled).not.toHaveBeenCalled();
  });
  it('never projects telemetry secrets, hash salt or unrelated persisted fields', () => {
    fs.writeFileSync(path.join(state.directory, 'telemetry-settings.json'), JSON.stringify({ hashSalt: 'PRIVATE-SALT', legacyDestination: { connectionString: 'PRIVATE-CONNECTION' } }));
    fs.writeFileSync(path.join(state.directory, 'telemetry-secret.bin'), 'PRIVATE-SECRET');
    expect(JSON.stringify(readRemoteAppSettings())).not.toContain('PRIVATE-');
  });
});

describe('remote settings follow-ups (#4059)', () => {
  it('reports a committed write separately from later revocation without disclosing the catalog', async () => {
    const view = await patchRemoteAppSettings(patch(readRemoteAppSettings().revision), () => {});
    const ended = () => { throw new RemoteAppSettingsError('authorization_changed'); };
    const reply = remoteAppSettingsReply(view, ended);
    expect(reply).toEqual({ status: 409, body: { error: 'settings_committed_connection_changed', committed: true } });
    expect(JSON.parse(fs.readFileSync(file(), 'utf8')).richChatContent).toBe(false);
    expect(reply.body).not.toHaveProperty('catalog');
    expect(remoteAppSettingsReply(view, () => {})).toEqual({ status: 200, body: view });
  });
  it('does not call an unanswered consent or a refused operation committed', () => {
    const ended = () => { throw new RemoteAppSettingsError('authorization_changed'); };
    for (const status of ['needs_confirmation', 'refused'] as const) {
      const view = { ...readRemoteAppSettings(), result: { status } };
      expect(() => remoteAppSettingsReply(view, ended)).toThrow('authorization_changed');
    }
  });
  it('reads each persisted source and the encrypted recipient once per GET', () => {
    const secret = path.join(state.directory, 'telemetry-secret.bin');
    fs.writeFileSync(secret, 'opaque encrypted recipient');
    readRemoteAppSettings(); // Warm the ordinary effective-value caches, as on a running host.
    const primary = vi.spyOn(settingsStore, 'peekStoredSettingsSync');
    const read = vi.mocked(fs.readFileSync).mockClear();
    readRemoteAppSettings();
    expect(primary.mock.calls.map(([name]) => name).sort()).toEqual(['annex-settings.json', 'chat-runtime-settings.json', 'experimental-settings.json', 'orchestrator-settings.json', 'telemetry-settings.json', 'update-settings.json']);
    expect(read.mock.calls.filter(([name]) => String(name) === secret)).toHaveLength(1);
  });
});

describe('reviewed update preference parity (#4269)', () => {
  const file = () => path.join(state.directory, 'update-settings.json');
  const row = (field: 'autoUpdate' | 'previewChannel') => readRemoteAppSettings().catalog!.find(r => r.key === `update.${field}`)!;
  const edit = (field: 'autoUpdate' | 'previewChannel', value: boolean) => ({ version: 1, key: `update.${field}`, value, expectedRevision: row(field).revision });
  it('projects explicit defaults without initializing/recovering updater settings or exposing bookkeeping', () => {
    fs.writeFileSync(`${file()}.bak`, JSON.stringify({ autoUpdate: false, previewChannel: true, lastCheckError: 'PRIVATE_ERROR' }));
    const get = vi.spyOn(updates, 'getSettings');
    expect(row('autoUpdate')).toMatchObject({ stored: null, effective: true, source: 'default', writable: true });
    expect(row('previewChannel')).toMatchObject({ stored: null, effective: false, source: 'default', writable: true });
    expect(get).not.toHaveBeenCalled();
    expect(fs.existsSync(file())).toBe(false);
    expect(JSON.stringify(readRemoteAppSettings())).not.toContain('PRIVATE_ERROR');
    expect(updater.startPeriodicChecks).not.toHaveBeenCalled();
  });
  it.each(['autoUpdate', 'previewChannel'] as const)('saves both boolean values for %s through local effects, preserving unrelated primary fields', async field => {
    fs.writeFileSync(file(), JSON.stringify({ ...updates.DEFAULT_UPDATE_SETTINGS, privateFuture: 'PRIVATE_VALUE', lastCheck: 'preserved' }));
    for (const value of [false, true]) {
      const view = await patchRemoteAppSettings(edit(field, value), () => {});
      expect(view.result?.status).toBe('completed');
      expect(view.catalog!.find(r => r.key === `update.${field}`)).toMatchObject({ stored: value, effective: value, source: 'saved' });
      const raw = JSON.parse(fs.readFileSync(file(), 'utf8'));
      expect(raw[field]).toBe(value);
      expect(raw.privateFuture).toBe('PRIVATE_VALUE'); expect(raw.lastCheck).toBe('preserved');
      expect(settingsChanged).toHaveBeenCalledWith('update');
      expect(raw.autoUpdate ? updater.startPeriodicChecks : updater.stopPeriodicChecks).toHaveBeenCalled();
      expect(JSON.stringify(view)).not.toContain('PRIVATE_VALUE');
    }
  });
  it.each(['theme', 'Preview'])('orders paired Preview preferences with %s rename held', async (first) => {
    state.useSavedPreview = true;
    await updates.saveSettings({ ...updates.DEFAULT_UPDATE_SETTINGS, autoUpdate: false, previewChannel: true });
    await themeService.saveSettings({ themeId: 'daffodil' });
    await themeService.changeSelection({ pairedThemes: true });
    const request = edit('previewChannel', false);
    const select = () => themeService.saveSettings({ themeId: 'dracula' });
    const disable = () => patchRemoteAppSettings(request, () => {});
    const themeFile = 'theme-settings.json', previewFile = 'update-settings.json';
    if (first === 'theme') {
      const [theme, update] = await holdSettingsPublication(state.directory, themeFile, previewFile, select, disable);
      expect(theme.status).toBe('fulfilled');
      expect(update).toMatchObject({ status: 'fulfilled', value: { result: { status: 'completed' } } });
    } else {
      const [update, theme] = await holdSettingsPublication(state.directory, previewFile, themeFile, disable, select);
      expect(update).toMatchObject({ status: 'fulfilled', value: { result: { status: 'completed' } } });
      expect(theme).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('Preview changed') }) });
    }
    expect(themeService.getSettings()).toEqual({ themeId: 'daffodil' });
  });

  it('preserves fresh primary fields and deletions even when the local cache was warmed earlier', async () => {
    fs.writeFileSync(file(), JSON.stringify({ autoUpdate: true, previewChannel: false, retained: 'old', removed: true }));
    updates.getSettings();
    fs.writeFileSync(file(), JSON.stringify({ autoUpdate: true, previewChannel: false, retained: 'new' }));
    await patchRemoteAppSettings(edit('previewChannel', true), () => {});
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8'));
    expect(raw).toMatchObject({ retained: 'new', previewChannel: true }); expect(raw).not.toHaveProperty('removed');
  });
  it.each(['{bad json', '{"autoUpdate":"false"}', '{"previewChannel":0}'])('refuses unreadable or malformed preferences without recovery or runtime effects: %s', raw => {
    fs.writeFileSync(file(), raw);
    fs.writeFileSync(`${file()}.bak`, '{"autoUpdate":true,"previewChannel":false}');
    expect(row('autoUpdate')).toMatchObject({ source: 'unreadable', writable: false });
    expect(row('previewChannel')).toMatchObject({ source: 'unreadable', writable: false });
    return expect(patchRemoteAppSettings(edit('autoUpdate', true), () => {})).rejects.toMatchObject({ code: 'settings_unreadable' }).then(() => {
      expect(fs.readFileSync(file(), 'utf8')).toBe(raw);
      expect(updater.saveSettings).not.toHaveBeenCalled(); expect(updater.startPeriodicChecks).not.toHaveBeenCalled(); expect(updater.stopPeriodicChecks).not.toHaveBeenCalled();
    });
  });
  it('rejects a source revision changed by the updater without applying runtime effects', async () => {
    const request = edit('autoUpdate', false);
    fs.writeFileSync(file(), JSON.stringify({ autoUpdate: true, previewChannel: false, lastCheck: 'new' }));
    await expect(patchRemoteAppSettings(request, () => {})).rejects.toMatchObject({ code: 'settings_changed' });
    expect(updater.saveSettings).not.toHaveBeenCalled();
  });
  it('rejects a queued write after a local update-settings save commits', async () => {
    const request = edit('previewChannel', true);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const local = updates.saveSettings({ ...updates.DEFAULT_UPDATE_SETTINGS, lastCheck: 'local' }, { prepare: () => held, check: () => {} });
    const remote = patchRemoteAppSettings(request, () => {});
    const refused = expect(remote).rejects.toMatchObject({ code: 'settings_changed' });
    release(); await local; await refused;
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toMatchObject({ lastCheck: 'local', previewChannel: false });
    expect(updater.startPeriodicChecks).not.toHaveBeenCalled(); expect(updater.stopPeriodicChecks).not.toHaveBeenCalled();
  });
  it('rejects original-authority retirement at the final atomic replacement and rolls the cache back', async () => {
    fs.writeFileSync(file(), JSON.stringify(updates.DEFAULT_UPDATE_SETTINGS));
    const request = edit('autoUpdate', false);
    let live = true;
    const open = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await open(...args); const sync = handle.sync.bind(handle);
      vi.spyOn(handle, 'sync').mockImplementationOnce(async () => { await sync(); live = false; }); return handle;
    });
    await expect(patchRemoteAppSettings(request, () => { if (!live) throw new RemoteAppSettingsError('authorization_changed'); })).rejects.toMatchObject({ code: 'authorization_changed' });
    expect(JSON.parse(fs.readFileSync(file(), 'utf8')).autoUpdate).toBe(true);
    expect(updates.getSettings().autoUpdate).toBe(true);
    expect(updater.startPeriodicChecks).not.toHaveBeenCalled(); expect(updater.stopPeriodicChecks).not.toHaveBeenCalled();
  });
});

describe('a CLI\'s Chat or Terminal default from a controller (#4668)', () => {
  const runtimeFile = () => path.join(state.directory, 'chat-runtime-settings.json');
  const row = (key: string) => readRemoteAppSettings().catalog!.find((r) => r.key === key)!;
  const write = (key: string, value: string, revision = row(key).revision, assertCurrent = () => {}) =>
    patchRemoteAppSettings({ version: 1, expectedRevision: revision, key, value }, assertCurrent);
  const orchestratorFile = () => path.join(state.directory, 'orchestrator-settings.json');
  const turnOn = (...enabled: string[]) => fs.writeFileSync(orchestratorFile(), JSON.stringify({ enabled, autoDetected: true }));
  beforeEach(() => turnOn('claude-code', 'codex-cli', 'copilot-cli'));

  it('shows each built-in CLI\'s saved mode, or Chat, as Settings › Agents & providers does', () => {
    fs.writeFileSync(runtimeFile(), JSON.stringify({ 'codex-cli': { mode: 'terminal' } }));
    expect(row('chatRuntime.claude-code')).toMatchObject({ stored: null, effective: 'chat', source: 'default', writable: true });
    expect(row('chatRuntime.codex-cli')).toMatchObject({ stored: 'terminal', effective: 'terminal', source: 'saved', writable: true });
  });

  it('saves one CLI\'s mode through the local cleaner, keeping its driver and the other CLIs', async () => {
    fs.writeFileSync(runtimeFile(), JSON.stringify({ 'claude-code': { mode: 'chat', driver: 'claude_stream_json' }, 'codex-cli': { mode: 'terminal' }, 'copilot-cli': { mode: 'chat', driver: 'copilot_acp' } }));
    const view = await write('chatRuntime.claude-code', 'terminal');
    expect(view.result).toEqual({ status: 'completed' });
    expect(JSON.parse(fs.readFileSync(runtimeFile(), 'utf8'))).toEqual({
      'claude-code': { mode: 'terminal', driver: 'claude_stream_json' }, 'codex-cli': { mode: 'terminal' },
      // The same cleaning as the local save: a driver the app no longer has is dropped.
      'copilot-cli': { mode: 'chat' },
    });
    expect(view.catalog!.find((r) => r.key === 'chatRuntime.claude-code')).toMatchObject({ stored: 'terminal', effective: 'terminal' });
  });

  it('refuses a stale revision after a local save, and writes nothing', async () => {
    const revision = row('chatRuntime.codex-cli').revision;
    fs.writeFileSync(runtimeFile(), JSON.stringify({ 'codex-cli': { mode: 'terminal' } }));
    await expect(write('chatRuntime.codex-cli', 'chat', revision)).rejects.toMatchObject({ code: 'settings_changed' });
    expect(JSON.parse(fs.readFileSync(runtimeFile(), 'utf8'))).toEqual({ 'codex-cli': { mode: 'terminal' } });
  });

  it('is not writable, and refuses, where the local page doesn\'t offer it: Chat off, or a CLI this computer lacks', async () => {
    fs.writeFileSync(file(), JSON.stringify({ chat: false }));
    expect(row('chatRuntime.claude-code')).toMatchObject({ writable: false, reason: expect.stringContaining('Chat is off') });
    await expect(write('chatRuntime.claude-code', 'terminal')).rejects.toMatchObject({ code: 'setting_unavailable' });
    fs.writeFileSync(file(), '{}');
    expect(row('chatRuntime.antigravity-cli')).toMatchObject({ writable: false, reason: expect.stringContaining('not available') });
    await expect(write('chatRuntime.antigravity-cli', 'terminal')).rejects.toMatchObject({ code: 'setting_unavailable' });
    expect(fs.existsSync(runtimeFile())).toBe(false);
  });

  it('is not writable for a CLI that is registered but turned off in Agents & CLIs, as the page hides its View', async () => {
    turnOn('claude-code');
    expect(row('chatRuntime.codex-cli')).toMatchObject({ writable: false, reason: expect.stringContaining('turned off') });
    await expect(write('chatRuntime.codex-cli', 'terminal')).rejects.toMatchObject({ code: 'setting_unavailable' });
    expect(row('chatRuntime.claude-code')).toMatchObject({ writable: true });
    // Unsaved: Claude Code only, as the page's default. A malformed list offers nothing.
    fs.rmSync(orchestratorFile());
    expect(row('chatRuntime.claude-code').writable).toBe(true);
    expect(row('chatRuntime.codex-cli').writable).toBe(false);
    fs.writeFileSync(orchestratorFile(), JSON.stringify({ enabled: 'codex-cli' }));
    expect(row('chatRuntime.codex-cli').writable).toBe(false);
    expect(fs.existsSync(runtimeFile())).toBe(false);
  });

  it('refuses, and writes nothing, when the CLI is turned off while the write is pending', async () => {
    // How many times a successful write checks, so the last check is the one at the final replacement.
    let checks = 0;
    await write('chatRuntime.codex-cli', 'chat', undefined, () => { checks++; });
    const before = fs.readFileSync(runtimeFile(), 'utf8');
    let call = 0;
    const pending = write('chatRuntime.codex-cli', 'terminal', undefined, () => { if (++call === checks) turnOn('claude-code'); });
    await expect(pending).rejects.toMatchObject({ code: expect.stringMatching(/^(settings_changed|setting_unavailable)$/) });
    expect(call).toBe(checks);
    expect(fs.readFileSync(runtimeFile(), 'utf8')).toBe(before);
    expect(row('chatRuntime.codex-cli')).toMatchObject({ stored: 'chat', writable: false });
  });

  it('refuses an unreadable map, a value that isn\'t chat or terminal, and a retired request', async () => {
    fs.writeFileSync(runtimeFile(), '{not json');
    expect(row('chatRuntime.claude-code')).toMatchObject({ source: 'unreadable', writable: false });
    await expect(write('chatRuntime.claude-code', 'terminal')).rejects.toMatchObject({ code: 'settings_unreadable' });
    fs.rmSync(runtimeFile());
    await expect(write('chatRuntime.claude-code', 'auto')).rejects.toMatchObject({ code: 'invalid_settings' });
    await expect(write('chatRuntime.claude-code', 'terminal', undefined, () => { throw new RemoteAppSettingsError('authorization_changed'); }))
      .rejects.toMatchObject({ code: 'authorization_changed' });
    expect(fs.existsSync(runtimeFile())).toBe(false);
  });
});

describe('voice rows for a paired computer (#5643), after the v1.0 graduation', () => {
  const row = (key: RemoteAppSettingKey) => readRemoteAppSettings().catalog!.find((setting) => setting.key === key)!;
  const edit = (key: RemoteAppSettingKey, value: boolean) => ({ version: 1, key, value, expectedRevision: row(key).revision });

  it.each([
    ['missing', null, { voice: true, remote: false }],
    ['saved false', { voiceDispatcher: false, voiceRemoteCalls: false }, { voice: false, remote: false }],
    ['saved true', { voiceDispatcher: true, voiceRemoteCalls: true }, { voice: true, remote: true }],
  ] as const)('agree with the host\'s own readers with the flags %s, in a stable build and with Preview on', async (_name, saved, expected) => {
    const { isRemoteVoiceCallsAllowed, isVoiceEnabled } = await import('./voice/voice-credentials');
    if (saved) fs.writeFileSync(file(), JSON.stringify(saved));
    for (const preview of [false, true]) {
      state.preview = preview;
      resetAllSettingsStoresForTests();
      expect(row('experimental.voiceDispatcher')).toMatchObject({ effective: expected.voice, source: saved ? 'saved' : 'default', writable: true });
      expect(row('experimental.voiceRemoteCalls')).toMatchObject({ effective: expected.remote, writable: false, reason: expect.stringContaining('only on the host') });
      expect(isVoiceEnabled()).toBe(expected.voice);
      expect(isRemoteVoiceCallsAllowed()).toBe(expected.remote);
    }
  });

  it('turns voice off and on from the paired computer in a stable build, running the same follow-ups as a local save', async () => {
    const { runExperimentalSettingsFollowUps } = await import('../ipc/app-handlers');
    state.preview = false;
    await patchRemoteAppSettings(edit('experimental.voiceDispatcher', false), () => {});
    expect(getStoredSettings().voiceDispatcher).toBe(false);
    expect(row('experimental.voiceDispatcher')).toMatchObject({ stored: false, effective: false });
    expect(runExperimentalSettingsFollowUps).toHaveBeenCalledTimes(1);
    await patchRemoteAppSettings(edit('experimental.voiceDispatcher', true), () => {});
    expect(row('experimental.voiceDispatcher')).toMatchObject({ stored: true, effective: true });
  });

  it('never grants calls from paired devices from a paired computer', async () => {
    await expect(patchRemoteAppSettings(edit('experimental.voiceRemoteCalls', true), () => {})).rejects.toMatchObject({ code: 'setting_unavailable' });
    expect(getStoredSettings().voiceRemoteCalls).toBeUndefined();
  });

  it('keeps group voice calls preview-only, exactly as before', async () => {
    fs.writeFileSync(file(), JSON.stringify({ voiceGroupCalls: true }));
    state.preview = false;
    expect(row('experimental.voiceGroupCalls')).toMatchObject({ stored: true, effective: false, writable: false, reason: 'This host build is not eligible for experimental features.' });
    await expect(patchRemoteAppSettings(edit('experimental.voiceGroupCalls', false), () => {})).rejects.toMatchObject({ code: 'setting_unavailable' });
    state.preview = true;
    expect(row('experimental.voiceGroupCalls')).toMatchObject({ stored: true, effective: true, writable: true });
    await patchRemoteAppSettings(edit('experimental.voiceGroupCalls', false), () => {});
    expect(getStoredSettings().voiceGroupCalls).toBe(false);
  });

  it('keeps the Antigravity CLI row for older clients: always listed and read-only, a saved false ignored, in any build', async () => {
    state.preview = false;
    const reason = expect.stringContaining('Agents & CLIs');
    expect(row('experimental.antigravityProvider')).toMatchObject({ stored: null, effective: true, writable: false, reason });
    fs.writeFileSync(file(), JSON.stringify({ antigravityProvider: false }));
    resetAllSettingsStoresForTests();
    expect(row('experimental.antigravityProvider')).toMatchObject({ stored: false, effective: true, writable: false, reason });
    await expect(patchRemoteAppSettings(edit('experimental.antigravityProvider', true), () => {})).rejects.toMatchObject({ code: 'setting_unavailable' });
    expect(getStoredSettings().antigravityProvider).toBe(false);
  });
});

