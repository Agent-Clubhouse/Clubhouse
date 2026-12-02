import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { app } from 'electron';
vi.mock('child_process', () => { throw new Error('Editor preference text must never be executed'); });
vi.mock('./managed-settings', () => { throw new Error('Metadata must not initialize managed settings'); });
vi.mock('./settings-store', () => { throw new Error('Metadata must not initialize or warm settings stores'); });
vi.mock('../ipc/file-handlers', () => { throw new Error('Metadata must not import editor execution handlers'); });
vi.mock('../ipc/settings-handlers', () => { throw new Error('Metadata must not import loading settings getters'); });
vi.mock('fs', async original => { const actual = await original<typeof import('fs')>(); return { ...actual, openSync: vi.fn(actual.openSync), readSync: vi.fn(actual.readSync), lstatSync: vi.fn(actual.lstatSync), realpathSync: vi.fn(() => { throw new Error('No command path resolution'); }), accessSync: vi.fn(() => { throw new Error('No executable probing'); }) }; });
import { EDITOR_SETTINGS } from '../../shared/settings-definitions';
import { captureEditorPreferences } from './remote-editor-preferences-source';
import { EDITOR_PREFERENCES_LIMITS as LIMIT, isEditorPreferencesSnapshot, type EditorPreferencesView } from '../../shared/remote-editor-preferences';
let root: string, originalRead: typeof fs.readSync;
const file = () => path.join(root, EDITOR_SETTINGS.filename);
const write = (v: unknown) => fs.writeFileSync(file(), JSON.stringify(v));
const disk = () => Object.fromEntries(fs.readdirSync(root).map(name => { const f = path.join(root, name), s = fs.lstatSync(f); return [name, { ino: s.ino, mtime: s.mtimeMs, bytes: s.isFile() ? fs.readFileSync(f).toString('base64') : null }]; }));
function view(): EditorPreferencesView {
  const v = captureEditorPreferences().snapshot(); expect(isEditorPreferencesSnapshot(v)).toBe(true);
  if (v.state !== 'recorded') throw new Error('fixture unavailable'); return v;
}
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'editor-prefs-')); vi.spyOn(app, 'getPath').mockImplementation(key => { if (key !== 'userData') throw new Error('unexpected path'); return root; });
  const actual = await vi.importActual<typeof import('fs')>('fs'); originalRead = actual.readSync;
  vi.mocked(fs.openSync).mockReset().mockImplementation(actual.openSync); vi.mocked(fs.readSync).mockReset().mockImplementation(originalRead); vi.mocked(fs.lstatSync).mockReset().mockImplementation(actual.lstatSync);
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
describe('fixed editor text metadata source', () => {
  it.each(['missing', 'empty'])('uses shared %s defaults without cold store initialization or recovery', mode => {
    if (mode === 'empty') write({}); fs.writeFileSync(path.join(root, '.editor-settings.json.tmp-other'), 'do not sweep'); const before = disk(), v = view();
    expect(v.editorCommand).toEqual({ stored: { state: 'absent', source: mode === 'missing' ? 'missing' : 'field' }, default: EDITOR_SETTINGS.defaults.editorCommand,
      resolved: { state: 'resolved', value: EDITOR_SETTINGS.defaults.editorCommand, source: 'default' }, effective: { state: 'unavailable', reason: 'host-cache-unobserved' } });
    expect(v.editorName.default).toBe(EDITOR_SETTINGS.defaults.editorName); expect(v.editorName.resolved).toMatchObject({ value: EDITOR_SETTINGS.defaults.editorName }); expect(disk()).toEqual(before);
  });
  it('does not create a missing userData root', () => {
    fs.rmdirSync(root); expect(view().editorCommand.stored).toEqual({ state: 'absent', source: 'missing' }); expect(fs.existsSync(root)).toBe(false);
  });
  it.each(['  $(touch PRIVATE_SENTINEL); `echo x` & ~/$HOME/editor --wait  ', 'C:\\Program Files\\PRIVATE\\editor.exe', '/PRIVATE_DO_NOT_PROBE/editor', ''])('returns literal command text #%# without executing, trimming, probing or resolving it', command => {
    write({ editorCommand: command, editorName: 'Literal editor', executable: '/PRIVATE_UNRELATED', env: { TOKEN: 'PRIVATE_SECRET' } }); const before = disk();
    vi.mocked(fs.lstatSync).mockClear(); const v = view();
    expect(v.editorCommand.stored).toEqual({ state: 'stored', value: command }); expect(v.editorCommand.resolved).toEqual({ state: 'resolved', value: command, source: 'stored' });
    expect(v.editorCommand.effective).toEqual({ state: 'unavailable', reason: 'host-cache-unobserved' });
    expect(JSON.stringify(v)).not.toMatch(/PRIVATE_UNRELATED|PRIVATE_SECRET|executable|env/);
    expect(vi.mocked(fs.openSync).mock.calls.every(([p, flags]) => p === file() && typeof flags === 'number' && !(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC)))).toBe(true);
    expect(vi.mocked(fs.lstatSync).mock.calls.every(([p]) => p === root || p === file())).toBe(true);
    expect(fs.realpathSync).not.toHaveBeenCalled(); expect(fs.accessSync).not.toHaveBeenCalled(); expect(disk()).toEqual(before); expect(fs.existsSync(path.join(root, 'PRIVATE_SENTINEL'))).toBe(false);
  });
  it('preserves complete bounded Unicode labels and command data without truncation', () => {
    const command = '界'.repeat(LIMIT.commandChars), name = '界'.repeat(LIMIT.nameChars); write({ editorCommand: command, editorName: name });
    const v = view(); expect(v.editorCommand.stored).toMatchObject({ value: command }); expect(v.editorName.stored).toMatchObject({ value: name }); expect(Buffer.byteLength(JSON.stringify(v))).toBeLessThanOrEqual(LIMIT.responseBytes);
    write({ editorCommand: `${command}x`, editorName: `${name}x` }); const tooLong = view();
    expect(tooLong.editorCommand.resolved).toEqual({ state: 'unavailable', reason: 'limit' }); expect(tooLong.editorName.resolved).toEqual({ state: 'unavailable', reason: 'limit' });
  });
  it.each([null, false, 1, {}, [], 'bad\ncommand', 'bad\u0000command', '\ud800'])('rejects invalid relevant text %j independently of a valid sibling', bad => {
    write({ editorCommand: bad, editorName: 'Valid' }); const v = view(); expect(v.editorCommand.resolved).toEqual({ state: 'unavailable', reason: 'invalid' }); expect(v.editorName.resolved).toMatchObject({ value: 'Valid' });
    write({ editorCommand: 'vim', editorName: bad }); const other = view(); expect(other.editorCommand.resolved).toMatchObject({ value: 'vim' }); expect(other.editorName.resolved).toEqual({ state: 'unavailable', reason: 'invalid' });
  });
  it.each([Buffer.from('{PRIVATE_BROKEN'), Buffer.from('[]'), Buffer.from('null'), Buffer.from('\ufeff{}'), Buffer.from([0xff, 0xfe])])('keeps malformed object/UTF-8 metadata unavailable (%#)', bytes => {
    fs.writeFileSync(file(), bytes); const before = disk(), v = view();
    expect(v.editorCommand.resolved).toEqual({ state: 'unavailable', reason: 'invalid' }); expect(v.editorName.resolved).toEqual({ state: 'unavailable', reason: 'invalid' }); expect(JSON.stringify(v)).not.toContain('PRIVATE'); expect(disk()).toEqual(before);
  });
  it('bounds primary bytes before allocating or reading and never repairs the file', () => {
    fs.writeFileSync(file(), 'x'.repeat(LIMIT.primaryBytes + 1)); expect(view().editorCommand.resolved).toEqual({ state: 'unavailable', reason: 'limit' }); expect(fs.readSync).not.toHaveBeenCalled(); expect(fs.statSync(file()).size).toBe(LIMIT.primaryBytes + 1);
  });
  it('keeps denied reads unavailable without returning private native errors', () => {
    write({ editorCommand: 'vim' }); vi.mocked(fs.openSync).mockImplementation(() => { throw new Error('PRIVATE_EACCES'); });
    const v = view(); expect(v.editorCommand.resolved).toEqual({ state: 'unavailable', reason: 'unreadable' }); expect(JSON.stringify(v)).not.toContain('PRIVATE');
  });
  it.each(['bytes', 'inode', 'root', 'missing-to-present'])('permanently retires on %s drift', kind => {
    if (kind !== 'missing-to-present') write({ editorCommand: 'vim' }); const source = captureEditorPreferences(); expect(source.current()).toBe(true);
    if (kind === 'bytes') write({ editorCommand: 'zed' });
    if (kind === 'inode') { fs.writeFileSync(`${file()}.new`, fs.readFileSync(file())); fs.renameSync(`${file()}.new`, file()); }
    if (kind === 'root') vi.mocked(app.getPath).mockReturnValue(`${root}-other`);
    if (kind === 'missing-to-present') write({});
    expect(source.current()).toBe(false); vi.mocked(app.getPath).mockReturnValue(root); write({ editorCommand: 'vim' }); expect(source.current()).toBe(false); expect(source.snapshot()).toEqual({ version: 1, state: 'unavailable', reason: 'changed' });
  });
  it('does not publish metadata changed during the descriptor read', () => {
    write({ editorCommand: 'vim' }); let changed = false;
    vi.mocked(fs.readSync).mockImplementation((...args: Parameters<typeof fs.readSync>) => { const count = originalRead(...args); if (!changed) { changed = true; write({ editorCommand: 'zed' }); } return count; });
    expect(captureEditorPreferences().snapshot()).toEqual({ version: 1, state: 'unavailable', reason: 'changed' });
  });
  it('returns detached text snapshots', () => {
    write({ editorCommand: 'vim' }); const source = captureEditorPreferences(), first = source.snapshot(); if (first.state !== 'recorded') throw new Error('fixture');
    first.editorCommand.default = 'changed'; first.editorCommand.resolved = { state: 'resolved', value: 'changed', source: 'stored' };
    expect(source.current()).toBe(true); expect(source.snapshot()).toMatchObject({ editorCommand: { default: EDITOR_SETTINGS.defaults.editorCommand, resolved: { value: 'vim' } } });
  });
  it.skipIf(process.platform === 'win32')('refuses symlinked primary and root without opening targets', () => {
    const elsewhere = path.join(root, 'elsewhere'); fs.writeFileSync(elsewhere, JSON.stringify({ editorCommand: 'vim' })); fs.symlinkSync(elsewhere, file());
    expect(view().editorCommand.resolved).toEqual({ state: 'unavailable', reason: 'unreadable' }); expect(fs.openSync).not.toHaveBeenCalled();
    const link = `${root}-link`; fs.symlinkSync(root, link); vi.mocked(app.getPath).mockReturnValue(link);
    try { expect(view().editorCommand.resolved).toEqual({ state: 'unavailable', reason: 'unreadable' }); expect(fs.openSync).not.toHaveBeenCalled(); }
    finally { fs.unlinkSync(link); }
  });
});
