import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
const state = vi.hoisted(() => ({ directory: '', safeMode: false }));
vi.mock('electron', () => ({ app: { getPath: () => state.directory, isPackaged: false } }));
vi.mock('./preview-eligible', () => ({ isPreviewEligible: () => false }));
vi.mock('./safe-mode', () => ({ isSafeModeActive: () => state.safeMode }));
vi.mock('../telemetry/feature-events', () => ({ settingsChanged: vi.fn() }));
vi.mock('../telemetry/facade', () => ({ tel: { count: vi.fn(), event: vi.fn() } }));
import { resetAllSettingsStoresForTests } from './settings-store';
import { getStoredSettings, setStoredFlag } from './experimental-settings';
import { patchRemoteAppSettings, readRemoteAppSettings, remoteAppSettingsFence, RemoteAppSettingsError } from './remote-app-settings';
const file = () => path.join(state.directory, 'experimental-settings.json');
const patch = (revision: string, enabled = false) => ({ version: 1, expectedRevision: revision, richChatContent: enabled });
beforeEach(() => { state.directory = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-app-settings-')); state.safeMode = false; resetAllSettingsStoresForTests(); });
afterEach(() => { fs.rmSync(state.directory, { recursive: true, force: true }); });

describe('human remote app settings, temporary settings only', () => {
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
  it('does not commit when the original pairing/request retires during file IO', async () => {
    fs.writeFileSync(file(), '{"richChatContent":true}');
    const revision = readRemoteAppSettings().revision;
    let live = true;
    const open = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const sync = handle.sync.bind(handle);
      vi.spyOn(handle, 'sync').mockImplementationOnce(async () => { await sync(); live = false; });
      return handle;
    });
    await expect(patchRemoteAppSettings(patch(revision), () => { if (!live) throw new RemoteAppSettingsError('authorization_changed'); })).rejects.toMatchObject({ code: 'authorization_changed' });
    expect(fs.readFileSync(file(), 'utf8')).toBe('{"richChatContent":true}');
    expect(getStoredSettings().richChatContent).toBe(true);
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
