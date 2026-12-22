import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
vi.mock('fs', async original => { const actual = await original<typeof import('fs')>(); return { ...actual, openSync: vi.fn(actual.openSync), readSync: vi.fn(actual.readSync), fstatSync: vi.fn(actual.fstatSync), closeSync: vi.fn(actual.closeSync) }; });
import { capturePassive, passiveField, passivePreference, readPassiveJsonFile, unlessBoolean } from './passive-json-file';

let root: string, folder: string, file: string, actual: typeof import('fs');
const MAX = 64, read = () => readPassiveJsonFile([root, folder], file, MAX);
beforeEach(async () => {
  actual = await vi.importActual<typeof import('fs')>('fs');
  for (const name of ['openSync', 'readSync', 'fstatSync', 'closeSync'] as const) vi.mocked(fs[name] as (...args: unknown[]) => unknown).mockReset().mockImplementation(actual[name] as (...args: unknown[]) => unknown);
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'passive-json-'))); folder = path.join(root, 'settings'); file = path.join(folder, 'saved.json');
  fs.mkdirSync(folder); fs.writeFileSync(file, '{"on":true}'); age();
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
/** Dates the folder long ago. Windows moves its times in steps, and two changes within one step would look like none. */
const age = () => fs.utimesSync(folder, 1, 1);
const replace = (body: string) => { fs.writeFileSync(`${file}.new`, body); fs.renameSync(`${file}.new`, file); };

describe('one bounded read of a settings file', () => {
  it('returns the content, and the same key until something changes', () => {
    const first = read(); expect(first).toEqual({ raw: { on: true }, missing: false, key: expect.stringMatching(/^[a-f0-9]{64}$/) }); expect(read()).toEqual(first);
    replace('{"on":true}'); age(); const replaced = read(); expect(replaced).toMatchObject({ raw: { on: true } }); expect(replaced.key).not.toBe(first.key);
    fs.writeFileSync(path.join(folder, 'neighbour'), ''); expect(read().key).not.toBe(replaced.key);
  });
  it('has another key for other content, even if the file looks untouched', () => {
    const first = read(); vi.mocked(fs.readSync).mockImplementationOnce(((fd: number, bytes: Buffer) => bytes.write('{"on":null}')) as typeof fs.readSync);
    const other = read(); expect(other).toMatchObject({ raw: { on: null } }); expect(other.key).not.toBe(first.key);
  });
  it('tells a missing file from a missing folder, creates neither, and notices when one appears', () => {
    fs.rmSync(file); const noFile = read(); expect(noFile).toMatchObject({ raw: {}, missing: 'file' });
    fs.rmdirSync(folder); const noFolder = read(); expect(noFolder).toMatchObject({ raw: {}, missing: 'folder' }); expect(noFolder.key).not.toBe(noFile.key);
    expect(fs.readdirSync(root)).toEqual([]); expect(fs.openSync).not.toHaveBeenCalled();
    fs.mkdirSync(folder); expect(read().key).not.toBe(noFolder.key);
  });
  it('refuses a file replaced between the look and the open', () => {
    vi.mocked(fs.openSync).mockImplementationOnce((...args) => { replace('{"on":false}'); return actual.openSync(...args); });
    expect(read()).toMatchObject({ reason: 'changed' }); expect(fs.readSync).not.toHaveBeenCalled();
  });
  it('refuses a file edited, or a folder changed, during the read', () => {
    vi.mocked(fs.readSync).mockImplementationOnce(((...args: Parameters<typeof fs.readSync>) => { const count = actual.readSync(...args); fs.appendFileSync(file, ' '); return count; }) as typeof fs.readSync);
    expect(read()).toMatchObject({ reason: 'changed' });
    vi.mocked(fs.readSync).mockImplementationOnce(((...args: Parameters<typeof fs.readSync>) => { const count = actual.readSync(...args); fs.writeFileSync(path.join(folder, 'neighbour'), ''); return count; }) as typeof fs.readSync);
    expect(read()).toMatchObject({ reason: 'changed' });
  });
  it('joins short reads and refuses one that ends early', () => {
    vi.mocked(fs.readSync).mockImplementation(((fd: number, bytes: Buffer, offset: number, length: number, at: number) => actual.readSync(fd, bytes, offset, Math.min(length, 3), at)) as typeof fs.readSync);
    expect(read()).toMatchObject({ raw: { on: true } }); expect(vi.mocked(fs.readSync).mock.calls.length).toBeGreaterThan(3);
    vi.mocked(fs.readSync).mockImplementationOnce(() => 0); expect(read()).toMatchObject({ reason: 'changed' });
  });
  it('allows exactly the limit and reads nothing above it', () => {
    fs.writeFileSync(file, `{}${' '.repeat(MAX - 2)}`); expect(read()).toMatchObject({ raw: {}, missing: false });
    vi.mocked(fs.readSync).mockClear(); fs.appendFileSync(file, ' '); expect(read()).toMatchObject({ reason: 'limit' }); expect(fs.readSync).not.toHaveBeenCalled();
  });
  it.each([Buffer.from('{broken'), Buffer.from(''), Buffer.from('null'), Buffer.from('[]'), Buffer.from('1'), Buffer.from('\ufeff{}'), Buffer.from('{"on":"\xff"}', 'latin1')])('never turns malformed content into settings (%#)', bytes => {
    fs.writeFileSync(file, bytes); const bad = read(); expect(bad).toEqual({ reason: 'invalid', key: expect.any(String) }); expect(fs.readFileSync(file)).toEqual(bytes);
    replace('{"on":true}'); expect(read().key).not.toBe(bad.key);
  });
  it('says only that it could not read, whatever the system said', () => {
    vi.mocked(fs.openSync).mockImplementationOnce(() => { throw new Error('PRIVATE_EACCES'); }); expect(read()).toEqual({ reason: 'unreadable', key: 'unreadable' });
    fs.rmSync(file); fs.mkdirSync(file); expect(read()).toEqual({ reason: 'unreadable', key: 'unreadable' });
  });
  it('always closes what it opened', () => {
    for (const body of ['{"on":true}', '{broken', 'x'.repeat(MAX + 1)]) { fs.writeFileSync(file, body); read(); }
    vi.mocked(fs.readSync).mockImplementationOnce(() => { throw new Error('gone'); }); fs.writeFileSync(file, '{}'); read();
    expect(vi.mocked(fs.closeSync).mock.calls.map(([fd]) => fd)).toEqual(vi.mocked(fs.openSync).mock.results.map(result => result.value as number)); expect(fs.openSync).toHaveBeenCalledTimes(4);
  });
  it.skipIf(process.platform === 'win32')('follows no link: not at the file, nor at a folder on the way', () => {
    const elsewhere = path.join(root, 'elsewhere'); fs.renameSync(folder, elsewhere); fs.symlinkSync(elsewhere, folder);
    expect(read()).toMatchObject({ reason: 'unreadable' });
    fs.unlinkSync(folder); fs.mkdirSync(folder); fs.symlinkSync(path.join(elsewhere, 'saved.json'), file); expect(read()).toMatchObject({ reason: 'unreadable' });
    fs.unlinkSync(file); fs.symlinkSync(path.join(root, 'nowhere'), file); expect(read()).toMatchObject({ reason: 'unreadable' }); expect(fs.openSync).not.toHaveBeenCalled();
  });
});

describe('the witness of a capture', () => {
  it('stays retired after the content, the place or the read failed once', () => {
    let where = 'a', key: string | null = 'one', deny = false; const take = () => capturePassive(() => where, () => { if (deny) throw new Error('denied'); return { key }; });
    for (const [change, undo] of [[() => { key = 'two'; }, () => { key = 'one'; }], [() => { where = 'b'; }, () => { where = 'a'; }], [() => { deny = true; }, () => { deny = false; }]]) {
      const source = take(); expect(source.current()).toBe(true); change(); expect(source.current()).toBe(false); undo(); expect(source.current()).toBe(false);
    }
  });
  it('is never current without evidence', () => {
    expect(capturePassive(() => 'a', () => ({ key: null })).current()).toBe(false);
    const failure = new Error('denied'), failed = capturePassive(() => 'a', (): { key: string } => { throw failure; }); expect(failed).toMatchObject({ original: undefined, failure }); expect(failed.current()).toBe(false);
  });
});

it('never shows an unknown saved value as the default', () => {
  fs.writeFileSync(file, '{"on":"yes","off":false}'); const saved = read();
  expect(passivePreference(passiveField<boolean>(saved, 'on', unlessBoolean), true).resolved).toEqual({ state: 'unavailable', reason: 'invalid' });
  expect(passivePreference(passiveField<boolean>(saved, 'off', unlessBoolean), true).resolved).toEqual({ state: 'resolved', value: false, source: 'stored' });
  expect(passivePreference(passiveField<boolean>(saved, 'toString', unlessBoolean), true)).toMatchObject({ stored: { state: 'absent', source: 'field' }, resolved: { value: true, source: 'default' } });
});
