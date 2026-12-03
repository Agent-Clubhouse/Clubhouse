/** Windows kernel proof for the admitted primitives; production saves remain refused. */
import * as fs from 'fs/promises';
import { constants } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadNativeFileSaveBinding } from './native-file-save-binding';
import { StagedFileSaves } from './annex-staged-file-saves';
import { WindowsStagedFileIO, nativeWindowsSyscalls, type NativeWindowsSyscalls } from './windows-staged-file-io';
import { PinnedWindowsPath } from './windows-staged-save-metadata';
import { requireWindowsSavePrimitiveBinding } from '../../../scripts/ci/require-windows-save-native';
const binding = loadNativeFileSaveBinding() as ReturnType<typeof loadNativeFileSaveBinding> & { windows?: NativeWindowsSyscalls };
if (process.env.CLUBHOUSE_REQUIRE_WINDOWS_NATIVE_SAVE === '1') requireWindowsSavePrimitiveBinding(binding);
const native = process.platform === 'win32' ? binding?.windows : undefined;
const original = Buffer.from('Windows original\n'.repeat(40000));
const owner = 'original-paired-window', current = async () => {};
let root: string, target: string, api: NativeWindowsSyscalls, io: WindowsStagedFileIO, saves: StagedFileSaves;
function withFile<T>(name: string, action: (handle: number) => T, access: 'inspect' | 'read' | 'write' = 'inspect'): T {
  const file = new PinnedWindowsPath(api, name, access); try { return action(file.handle); } finally { file.close(); }
}
describe.skipIf(process.platform !== 'win32' || !native)('real Windows save primitives before publication admission', () => {
  beforeEach(async () => {
    api = native!; root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'large-save-primitives-'))); target = path.join(root, 'file.txt');
    await fs.writeFile(target, original); io = new WindowsStagedFileIO(api); saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), windowsBackend: io });
  });
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });
  it('keeps production Windows large saves refused before journal or stage effects', async () => {
    expect(binding!.backendReady).toBe(false); expect(nativeWindowsSyscalls()).toBeUndefined();
    const production = new StagedFileSaves({ journalRoot: () => path.join(root, 'production-journal') });
    expect(await production.operation(target, { op: 'saveCheck' }, owner, current)).toMatchObject({ supported: false, reason: 'unsupported_windows_native_save_guarantees' });
    for (const op of ['saveBegin', 'saveChunk', 'saveCommit', 'saveStatus', 'saveAbort'] as const) {
      await expect(production.operation(target, { op, session: randomUUID() }, owner, current)).rejects.toThrow('unsupported_windows_native_save_guarantees');
    }
    expect(await fs.readdir(root)).toEqual(['file.txt']); expect(await fs.readFile(target)).toEqual(original);
  });
  it('creates a private file exclusively, flushes bytes and refuses a name collision', async () => {
    const directory = path.join(root, 'journal'); await io.async.mkdir(directory, { mode: 0o700 });
    const name = path.join(directory, `${randomUUID()}.json`);
    const handle = await io.async.open(name, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await handle.writeFile('private journal'); await handle.sync(); expect(io.rawStat(name).privateAccess).toBe(true); }
    finally { await handle.close(); }
    await expect(io.async.open(name, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await fs.readFile(name, 'utf8')).toBe('private journal'); io.checkDirectorySync(directory);
    withFile(name, file => withFile(directory, parent => expect(() => api.rename(file, parent, 'unpublished.json', api.stat(file).witness, null)).toThrow('windows_rename_not_admitted')), 'write');
    expect(await fs.readdir(directory)).toEqual([path.basename(name)]);
  });
  it('refuses an alias-only request before journal or stage allocation', async () => {
    const long = path.join(root, 'Quarterly Report.docx'); await fs.rename(target, long); target = long;
    const names = withFile(target, handle => api.extras(handle));
    expect(names.shortName.length, 'kernel alias fixture must contain a real 8.3 alias').toBeGreaterThan(0);
    expect(names.shortName.toUpperCase()).not.toBe(names.primaryName.toUpperCase());
    target = path.join(root, names.shortName);
    expect(await saves.operation(target, { op: 'saveCheck' }, owner, current)).toMatchObject({ supported: false, reason: 'unsupported_windows_short_name' });
    expect(await fs.readdir(root)).toEqual(['Quarterly Report.docx']); expect(await fs.readFile(long)).toEqual(original);
  });
  it('refuses a named NTFS alternate data stream before journal or stage allocation', async () => {
    await fs.writeFile(`${target}:Zone.Identifier`, 'visible stream');
    expect(await saves.operation(target, { op: 'saveCheck' }, owner, current)).toMatchObject({ supported: false, reason: 'unsupported_windows_named_streams' });
    expect(await fs.readFile(`${target}:Zone.Identifier`, 'utf8')).toBe('visible stream'); expect(await fs.readdir(root)).toEqual(['file.txt']);
  });
  it.each(['final', 'ancestor'])('refuses a %s junction without following it or creating a journal', async kind => {
    const alias = path.join(root, 'alias'); await fs.symlink(root, alias, 'junction'); target = kind === 'final' ? alias : path.join(alias, 'file.txt');
    expect(await saves.operation(target, { op: 'saveCheck' }, owner, current)).toMatchObject({ supported: false, reason: 'unsupported_windows_reparse_point' });
    expect(await fs.readFile(path.join(root, 'file.txt'))).toEqual(original); expect(await fs.readdir(root)).not.toContain('journal');
  });
  it('refuses hardlinks without silently breaking either name', async () => {
    const other = path.join(root, 'other.txt'); await fs.link(target, other);
    expect(await saves.operation(target, { op: 'saveCheck' }, owner, current)).toMatchObject({ supported: false, reason: 'unsupported_hardlinked_file' });
    expect((await fs.stat(target)).ino).toBe((await fs.stat(other)).ino); expect(await fs.readFile(other)).toEqual(original); expect(await fs.readdir(root)).not.toContain('journal');
  });
});
