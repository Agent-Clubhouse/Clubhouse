import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { app } from 'electron';
vi.mock('./managed-settings', () => { throw new Error('Metadata must not initialize managed settings'); });
vi.mock('./settings-store', () => { throw new Error('Metadata must not initialize or warm settings stores'); });
vi.mock('./plugin-storage', () => { throw new Error('Metadata must not scan Browser plugin KV'); });
vi.mock('../browser-file-access', () => { throw new Error('Retired security keys are not Browser access evidence'); });
vi.mock('fs', async original => { const actual = await original<typeof import('fs')>(); return { ...actual, openSync: vi.fn(actual.openSync), readSync: vi.fn(actual.readSync) }; });
import { CLIPBOARD_SETTINGS, isClipboardCompatPlatform } from '../../shared/settings-definitions';
import { captureClipboardSecurityPreferences } from './remote-clipboard-security-preferences-source';
import { CLIPBOARD_PREFERENCES_LIMITS, isClipboardSecurityPreferencesSnapshot, type ClipboardSecurityPreferencesView } from '../../shared/remote-clipboard-security-preferences';
let root: string, originalRead: typeof fs.readSync;
const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
const file = () => path.join(root, CLIPBOARD_SETTINGS.filename);
const write = (v: unknown) => fs.writeFileSync(file(), JSON.stringify(v));
const disk = () => Object.fromEntries(fs.readdirSync(root).map(name => { const f = path.join(root, name), s = fs.lstatSync(f); return [name, { ino: s.ino, mtime: s.mtimeMs, bytes: s.isFile() ? fs.readFileSync(f).toString('base64') : null }]; }));
function view(): ClipboardSecurityPreferencesView {
  const v = captureClipboardSecurityPreferences().snapshot(); expect(isClipboardSecurityPreferencesSnapshot(v)).toBe(true);
  if (v.state !== 'recorded') throw new Error('fixture unavailable'); return v;
}
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'clipboard-prefs-')); vi.spyOn(app, 'getPath').mockImplementation(key => { if (key !== 'userData') throw new Error('unexpected path'); return root; });
  const actual = await vi.importActual<typeof import('fs')>('fs'); originalRead = actual.readSync;
  vi.mocked(fs.openSync).mockReset().mockImplementation(actual.openSync); vi.mocked(fs.readSync).mockReset().mockImplementation(originalRead);
});
afterEach(() => { Object.defineProperty(process, 'platform', platformDescriptor); vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
describe('fixed allowlisted clipboard preference source', () => {
  it.each(['darwin', 'linux', 'win32'])('reports the shared %s platform default as default, never stored or managed policy', platform => {
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: platform }); const result = view().clipboardCompat;
    expect(result.stored).toEqual({ state: 'absent', source: 'missing' });
    expect(result.default).toEqual({ value: platform === 'win32', source: 'default', reason: 'platform' });
    expect(result.default.value).toBe(isClipboardCompatPlatform(platform));
    expect(result.resolved).toEqual({ state: 'resolved', value: platform === 'win32', source: 'default', reason: 'platform' });
    expect(result.effective).toEqual({ state: 'unavailable', reason: 'host-cache-unobserved' }); expect(fs.readdirSync(root)).toEqual([]);
  });
  it('distinguishes a present empty primary from a missing one, without initialization, recovery or temp sweeping', () => {
    write({}); fs.writeFileSync(path.join(root, '.clipboard-settings.json.tmp-other'), 'do not sweep'); const before = disk(), result = view();
    expect(result.clipboardCompat.stored).toEqual({ state: 'absent', source: 'field' }); expect(disk()).toEqual(before);
    expect(vi.mocked(fs.openSync).mock.calls.every(([p, flags]) => p === file() && typeof flags === 'number' && !(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC)))).toBe(true);
  });
  it('never creates a missing userData root', () => {
    fs.rmdirSync(root); expect(view().clipboardCompat.stored).toEqual({ state: 'absent', source: 'missing' }); expect(fs.existsSync(root)).toBe(false);
  });
  it.each([true, false])('keeps explicit %s separate from the platform default and ignores security/content siblings', value => {
    write({ clipboardCompat: value, content: 'PRIVATE_CLIPBOARD', allowLocalFileWebviews: true });
    fs.writeFileSync(path.join(root, 'security-settings.json'), JSON.stringify({ allowLocalFileWebviews: true, secret: 'PRIVATE_SECURITY' }));
    fs.writeFileSync(path.join(root, 'settings-app-browser.json'), JSON.stringify({ allowFileProtocol: true }));
    const before = disk(), result = view();
    expect(result.clipboardCompat).toMatchObject({ stored: { state: 'stored', value }, resolved: { state: 'resolved', value, source: 'stored' }, effective: { state: 'unavailable' } });
    expect(result.clipboardCompat.default).toEqual({ value: isClipboardCompatPlatform(process.platform), source: 'default', reason: 'platform' });
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|security|allowLocalFileWebviews|allowFileProtocol|content/); expect(disk()).toEqual(before);
    expect(vi.mocked(fs.openSync).mock.calls.every(([p]) => p === file())).toBe(true);
  });
  it.each([Buffer.from('{PRIVATE_BROKEN'), Buffer.from('[]'), Buffer.from('null'), Buffer.from('\ufeff{}'), Buffer.from([0xff, 0xfe])])('keeps invalid JSON/object/UTF-8 metadata unavailable (%#)', bytes => {
    fs.writeFileSync(file(), bytes); const before = disk(), result = view();
    expect(result.clipboardCompat.stored).toEqual({ state: 'unavailable', reason: 'invalid' }); expect(result.clipboardCompat.resolved).toEqual({ state: 'unavailable', reason: 'invalid' });
    expect(JSON.stringify(result)).not.toContain('PRIVATE'); expect(disk()).toEqual(before);
  });
  it.each([null, 0, 'false', {}, []])('never guesses default/off from an invalid selected value %j', value => {
    write({ clipboardCompat: value }); expect(view().clipboardCompat.resolved).toEqual({ state: 'unavailable', reason: 'invalid' });
  });
  it('bounds primary bytes before allocation/reading and leaves the source intact', () => {
    fs.writeFileSync(file(), 'x'.repeat(CLIPBOARD_PREFERENCES_LIMITS.primaryBytes + 1));
    expect(view().clipboardCompat.resolved).toEqual({ state: 'unavailable', reason: 'limit' }); expect(fs.readSync).not.toHaveBeenCalled(); expect(fs.statSync(file()).size).toBe(CLIPBOARD_PREFERENCES_LIMITS.primaryBytes + 1);
  });
  it('keeps denied access explicit without leaking raw native errors', () => {
    write({ clipboardCompat: true }); vi.mocked(fs.openSync).mockImplementation(() => { throw new Error('PRIVATE_EACCES'); });
    const result = view(); expect(result.clipboardCompat.resolved).toEqual({ state: 'unavailable', reason: 'unreadable' }); expect(JSON.stringify(result)).not.toContain('PRIVATE');
  });
  it.each(['bytes', 'inode', 'root', 'platform', 'missing-to-present'])('permanently retires on %s drift', kind => {
    if (kind !== 'missing-to-present') write({ clipboardCompat: true }); const source = captureClipboardSecurityPreferences(); expect(source.current()).toBe(true);
    if (kind === 'bytes') write({ clipboardCompat: false });
    if (kind === 'inode') { fs.writeFileSync(`${file()}.new`, fs.readFileSync(file())); fs.renameSync(`${file()}.new`, file()); }
    if (kind === 'root') vi.mocked(app.getPath).mockReturnValue(`${root}-other`);
    if (kind === 'platform') Object.defineProperty(process, 'platform', { ...platformDescriptor, value: process.platform === 'win32' ? 'darwin' : 'win32' });
    if (kind === 'missing-to-present') write({});
    expect(source.current()).toBe(false); vi.mocked(app.getPath).mockReturnValue(root); Object.defineProperty(process, 'platform', platformDescriptor); write({ clipboardCompat: true });
    expect(source.current()).toBe(false); expect(source.snapshot()).toEqual({ version: 1, state: 'unavailable', reason: 'changed' });
  });
  it('does not publish metadata changed during its descriptor read', () => {
    write({ clipboardCompat: true }); let changed = false;
    vi.mocked(fs.readSync).mockImplementation((...args: Parameters<typeof fs.readSync>) => { const count = originalRead(...args); if (!changed) { changed = true; write({ clipboardCompat: false }); } return count; });
    expect(captureClipboardSecurityPreferences().snapshot()).toEqual({ version: 1, state: 'unavailable', reason: 'changed' });
  });
  it('returns detached snapshots', () => {
    write({ clipboardCompat: true }); const source = captureClipboardSecurityPreferences(), first = source.snapshot(); if (first.state !== 'recorded') throw new Error('fixture');
    first.clipboardCompat.default.value = !first.clipboardCompat.default.value; first.clipboardCompat.resolved = { state: 'resolved', value: false, source: 'stored' };
    expect(source.current()).toBe(true); expect(source.snapshot()).toMatchObject({ clipboardCompat: { default: { value: isClipboardCompatPlatform(process.platform) }, resolved: { value: true } } });
  });
  it.skipIf(process.platform === 'win32')('refuses symlinked primary and root without opening targets', () => {
    const elsewhere = path.join(root, 'elsewhere'); fs.writeFileSync(elsewhere, JSON.stringify({ clipboardCompat: true })); fs.symlinkSync(elsewhere, file());
    expect(view().clipboardCompat.resolved).toEqual({ state: 'unavailable', reason: 'unreadable' }); expect(fs.openSync).not.toHaveBeenCalled();
    const link = `${root}-link`; fs.symlinkSync(root, link); vi.mocked(app.getPath).mockReturnValue(link);
    try { expect(view().clipboardCompat.resolved).toEqual({ state: 'unavailable', reason: 'unreadable' }); expect(fs.openSync).not.toHaveBeenCalled(); }
    finally { fs.unlinkSync(link); }
  });
});
