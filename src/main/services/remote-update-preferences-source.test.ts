import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { app } from 'electron';
vi.mock('./auto-update-service', () => { throw new Error('A preference read must never import or run the updater'); });
vi.mock('./preview-eligible', () => { throw new Error('A saved Preview preference is not build eligibility'); });
vi.mock('fs', async original => { const actual = await original<typeof import('fs')>(); return { ...actual, openSync: vi.fn(actual.openSync), readSync: vi.fn(actual.readSync) }; });
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import { getSettings as getLocalSettings } from './update-settings';
import { resetAllSettingsStoresForTests } from './settings-store';
import { captureUpdatePreferences } from './remote-update-preferences-source';
import { UPDATE_PREFERENCES_LIMITS, isUpdatePreferencesSnapshot, type UpdatePreferencesView } from '../../shared/remote-update-preferences';
let root: string, originalRead: typeof fs.readSync, originalOpen: typeof fs.openSync;
const file = () => path.join(root, 'update-settings.json');
const write = (v: unknown) => fs.writeFileSync(file(), JSON.stringify(v));
const disk = () => Object.fromEntries(fs.readdirSync(root).map(name => { const f = path.join(root, name), s = fs.lstatSync(f); return [name, { ino: s.ino, mtime: s.mtimeMs, bytes: s.isFile() ? fs.readFileSync(f).toString('base64') : null }]; }));
function view(): UpdatePreferencesView {
  const v = captureUpdatePreferences().snapshot(); expect(isUpdatePreferencesSnapshot(v)).toBe(true);
  if (v.state !== 'recorded') throw new Error('fixture unavailable'); return v;
}
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'update-prefs-')); vi.spyOn(app, 'getPath').mockImplementation(key => { if (key !== 'userData') throw new Error('unexpected path'); return root; }); resetAllSettingsStoresForTests();
  const actual = await vi.importActual<typeof import('fs')>('fs'); originalRead = actual.readSync; originalOpen = actual.openSync;
  vi.mocked(fs.openSync).mockReset().mockImplementation(originalOpen); vi.mocked(fs.readSync).mockReset().mockImplementation(originalRead);
});
afterEach(() => { resetAllSettingsStoresForTests(); vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
describe('passive update preference evidence', () => {
  it.each(['missing', 'empty'])('reports verified %s defaults without recovery, temp sweeping or writes', mode => {
    if (mode === 'empty') write({}); fs.writeFileSync(path.join(root, '.update-settings.json.tmp-other'), 'do not sweep'); const before = disk(), v = view();
    expect(v.autoUpdate).toEqual({ stored: { state: 'absent', source: mode === 'missing' ? 'missing' : 'field' }, default: true, resolved: { state: 'resolved', value: true, source: 'default' }, effective: { state: 'unavailable', reason: 'host-cache-unobserved' } });
    expect(v.previewChannel).toMatchObject({ default: false, resolved: { value: false } }); expect(disk()).toEqual(before);
    expect(vi.mocked(fs.openSync).mock.calls.every(([p, flags]) => p === file() && typeof flags === 'number' && !(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC)))).toBe(true);
  });
  it('does not create a missing root', () => {
    fs.rmdirSync(root); expect(view().autoUpdate.resolved).toMatchObject({ value: true }); expect(fs.existsSync(root)).toBe(false);
  });
  it('matches ordinary local preference defaults', () => {
    const v = view(), local = getLocalSettings(); expect(v.autoUpdate.default).toBe(local.autoUpdate); expect(v.previewChannel.default).toBe(local.previewChannel);
  });
  it.each([false, true])('preserves explicit autoUpdate=%s and Preview opt-in without exposing status or private siblings', enabled => {
    write({ autoUpdate: enabled, previewChannel: !enabled, lastCheck: 'PRIVATE_TIME', lastCheckError: 'PRIVATE_ERROR', dismissedVersion: 'PRIVATE_VERSION', lastSeenVersion: 'PRIVATE_SEEN', artifactUrl: '/PRIVATE_URL' });
    const before = disk(), v = view();
    expect(v.autoUpdate).toMatchObject({ stored: { state: 'stored', value: enabled }, default: true, resolved: { value: enabled, source: 'stored' }, effective: { state: 'unavailable' } });
    expect(v.previewChannel).toMatchObject({ stored: { value: !enabled }, default: false, resolved: { value: !enabled } });
    expect(JSON.stringify(v)).not.toMatch(/PRIVATE|lastCheck|dismissedVersion|lastSeenVersion|artifactUrl/); expect(disk()).toEqual(before);
  });
  it('does not initialize a cold settings cache or mistake a warm divergent cache for current primary evidence', () => {
    write({ autoUpdate: false, previewChannel: true }); view(); write({ autoUpdate: true, previewChannel: false });
    // If the source had warmed the store, this first local get would still contain false/true.
    expect(getLocalSettings()).toMatchObject({ autoUpdate: true, previewChannel: false });
    write({ autoUpdate: false, previewChannel: true }); const before = disk(), v = view();
    expect(v.autoUpdate.resolved).toMatchObject({ value: false }); expect(v.previewChannel.resolved).toMatchObject({ value: true });
    expect(v.autoUpdate.effective).toEqual({ state: 'unavailable', reason: 'host-cache-unobserved' }); expect(v.previewChannel.effective).toEqual(v.autoUpdate.effective);
    expect(getLocalSettings()).toMatchObject({ autoUpdate: true, previewChannel: false }); expect(disk()).toEqual(before);
  });
  it.each([Buffer.from('{PRIVATE_BROKEN'), Buffer.from('[]'), Buffer.from('null'), Buffer.from('\ufeff{}'), Buffer.from([0xff, 0xfe])])('never renders malformed primary #%# as auto-update off or verified defaults', bytes => {
    fs.writeFileSync(file(), bytes); const before = disk(), v = view();
    for (const pref of [v.autoUpdate, v.previewChannel]) {
      expect(pref.stored).toEqual({ state: 'unavailable', reason: 'invalid' }); expect(pref.resolved).toEqual({ state: 'unavailable', reason: 'invalid' }); expect(pref.effective.state).toBe('unavailable');
    }
    expect(v.autoUpdate.default).toBe(true); expect(JSON.stringify(v)).not.toContain('PRIVATE'); expect(disk()).toEqual(before);
  });
  it.each([null, 0, 'false', {}, []])('rejects invalid selected field %j independently of a valid sibling', bad => {
    write({ autoUpdate: bad, previewChannel: true }); const v = view();
    expect(v.autoUpdate.resolved).toEqual({ state: 'unavailable', reason: 'invalid' }); expect(v.previewChannel.resolved).toMatchObject({ state: 'resolved', value: true });
    write({ autoUpdate: false, previewChannel: bad }); const other = view(); expect(other.autoUpdate.resolved).toMatchObject({ state: 'resolved', value: false }); expect(other.previewChannel.resolved.state).toBe('unavailable');
  });
  it('checks the byte limit before reading and never truncates or repairs the primary', () => {
    fs.writeFileSync(file(), 'x'.repeat(UPDATE_PREFERENCES_LIMITS.primaryBytes + 1)); const v = view();
    expect(v.autoUpdate.resolved).toEqual({ state: 'unavailable', reason: 'limit' }); expect(fs.readSync).not.toHaveBeenCalled(); expect(fs.statSync(file()).size).toBe(UPDATE_PREFERENCES_LIMITS.primaryBytes + 1);
  });
  it('reports denied reads explicitly, without echoing private native errors', () => {
    write({ autoUpdate: false }); vi.mocked(fs.openSync).mockImplementation(() => { throw new Error('PRIVATE_EACCES'); });
    const v = view(); expect(v.autoUpdate.resolved).toEqual({ state: 'unavailable', reason: 'unreadable' }); expect(v.previewChannel.resolved.state).toBe('unavailable'); expect(JSON.stringify(v)).not.toContain('PRIVATE');
  });
  it.each(['bytes', 'inode', 'root', 'missing-to-present'])('permanently retires the original snapshot on %s changes', kind => {
    if (kind !== 'missing-to-present') write({ autoUpdate: true }); const source = captureUpdatePreferences(); expect(source.current()).toBe(true);
    if (kind === 'bytes') write({ autoUpdate: false });
    if (kind === 'inode') { fs.writeFileSync(`${file()}.new`, fs.readFileSync(file())); fs.renameSync(`${file()}.new`, file()); }
    if (kind === 'root') vi.mocked(app.getPath).mockReturnValue(`${root}-other`);
    if (kind === 'missing-to-present') write({});
    expect(source.current()).toBe(false); vi.mocked(app.getPath).mockReturnValue(root); write({ autoUpdate: true });
    expect(source.current()).toBe(false); expect(source.snapshot()).toEqual({ version: 1, state: 'unavailable', reason: 'changed' });
  });
  it('does not publish metadata that changes during the descriptor read', () => {
    write({ autoUpdate: true }); let changed = false;
    vi.mocked(fs.readSync).mockImplementation((...args: Parameters<typeof fs.readSync>) => { const count = originalRead(...args); if (!changed) { changed = true; write({ autoUpdate: false }); } return count; });
    expect(captureUpdatePreferences().snapshot()).toEqual({ version: 1, state: 'unavailable', reason: 'changed' });
  });
  it('returns detached snapshots without allowing a consumer to change retained preferences', () => {
    write({ autoUpdate: false }); const source = captureUpdatePreferences(), first = source.snapshot(); if (first.state !== 'recorded') throw new Error('fixture');
    first.autoUpdate.default = false; first.autoUpdate.resolved = { state: 'resolved', value: true, source: 'stored' };
    expect(source.current()).toBe(true); expect(source.snapshot()).toMatchObject({ autoUpdate: { default: true, resolved: { value: false } } });
  });
  it.skipIf(process.platform === 'win32')('refuses symlinked primary and root without opening their targets', () => {
    const elsewhere = path.join(root, 'elsewhere'); fs.writeFileSync(elsewhere, JSON.stringify({ autoUpdate: false })); fs.symlinkSync(elsewhere, file());
    expect(view().autoUpdate.resolved).toEqual({ state: 'unavailable', reason: 'unreadable' }); expect(fs.openSync).not.toHaveBeenCalled();
    const link = `${root}-link`; fs.symlinkSync(root, link); vi.mocked(app.getPath).mockReturnValue(link);
    try { expect(view().autoUpdate.resolved).toEqual({ state: 'unavailable', reason: 'unreadable' }); expect(fs.openSync).not.toHaveBeenCalled(); }
    finally { fs.unlinkSync(link); }
  });
});
