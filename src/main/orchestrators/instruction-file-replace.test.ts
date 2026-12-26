import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { withRemoteManagementAuthority } from '../services/remote-management-authority';
import { replaceInstructionFileIfUnchanged as replace } from './instruction-file-replace';
import type { InstructionReplacementPrecondition } from './types';

// Keep real files and handles, with spyable syscall boundaries for deterministic races.
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>() }));
vi.mock('fs/promises', async original => ({ ...await original<typeof import('fs/promises')>() }));

const original = 'café\n';
const next = '# Updated 🐦\n';
const limit = 2 * 1024 * 1024;
const safeFlags = (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
let root: string;
let file: string;

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'replace-')));
  file = path.join(root, 'AGENTS.md');
  fs.writeFileSync(file, original);
  if (process.platform !== 'win32') fs.chmodSync(file, 0o640);
});

afterEach(() => removeTestTempDirSync(root));

function guard() {
  return {
    prepare: vi.fn<InstructionReplacementPrecondition['prepare']>(async () => {}),
    check: vi.fn<InstructionReplacementPrecondition['check']>(),
  };
}

function expectUnchanged() {
  expect(fs.readFileSync(file, 'utf8')).toBe(original);
  expect(fs.readdirSync(root)).toEqual(['AGENTS.md']);
}

// Isolate one observation at a time, including nanosecond-only changes.
function drift(stat: fs.BigIntStats, field: 'type' | 'link' | 'ino' | 'dev' | 'size' | 'mtimeNs' | 'ctimeNs') {
  if (field === 'type') stat.isFile = () => false;
  else if (field === 'link') stat.isSymbolicLink = () => true;
  else stat[field] += 1n;
  return stat;
}

describe('reading the original', () => {
  it('rejects directories and links without opening them', async () => {
    const dir = fs.mkdtempSync(path.join(root, 'other-'));
    const link = path.join(root, 'link');
    fs.symlinkSync(dir, link, 'junction');
    const open = vi.spyOn(fsp, 'open');
    for (const target of [dir, link]) await expect(replace(target, '', next)).resolves.toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it.each(['type', 'ino', 'dev'] as const)('closes an opened file with changed %s without reading it', async field => {
    const handle = await fsp.open(file, 'r');
    const read = vi.spyOn(handle, 'read');
    const opened = await handle.stat({ bigint: true });
    vi.spyOn(handle, 'stat').mockResolvedValueOnce(drift(opened, field));
    vi.spyOn(fsp, 'open').mockResolvedValueOnce(handle);
    await expect(replace(file, original, next, guard())).resolves.toBe(false);
    expect(read).not.toHaveBeenCalled();
    expect(handle.fd).toBe(-1);
    expectUnchanged();
  });

  it('rejects stale text before preparing or staging', async () => {
    const fence = guard();
    const write = vi.spyOn(fsp, 'writeFile');
    await expect(replace(file, 'stale', next, fence)).resolves.toBe(false);
    expect(fence.prepare).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expectUnchanged();
  });

  it('accepts exactly 2 MiB including the UTF-8 BOM as part of the expected text', async () => {
    const text = '\uFEFF' + 'x'.repeat(limit - 3);
    fs.writeFileSync(file, text);
    await expect(replace(file, text, next, guard())).resolves.toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe(next);
  });

  it('applies the size cap before open only for guarded replacements', async () => {
    const text = 'x'.repeat(limit + 1);
    fs.writeFileSync(file, text);
    const open = vi.spyOn(fsp, 'open');
    await expect(replace(file, text, next, guard())).rejects.toThrow('instructions_too_large');
    expect(open).not.toHaveBeenCalled();
    await expect(replace(file, text, next)).resolves.toBe(true);
  });

  it('detects growth by one byte after lstat and closes the handle on overflow', async () => {
    fs.writeFileSync(file, Buffer.alloc(limit));
    const open = fsp.open;
    const opened = vi.spyOn(fsp, 'open').mockImplementationOnce((...args) => {
      fs.appendFileSync(file, 'x');
      return open(...args);
    });
    await expect(replace(file, '', next, guard())).rejects.toThrow('instructions_too_large');
    expect((await opened.mock.results[0].value).fd).toBe(-1);
  });

  it('uses fatal UTF-8 decoding for a guarded write and ordinary text decoding otherwise', async () => {
    fs.writeFileSync(file, Buffer.from([0xff]));
    await expect(replace(file, '\uFFFD', next, guard())).rejects.toThrow(TypeError);
    expect(fs.readFileSync(file)).toEqual(Buffer.from([0xff]));
    await expect(replace(file, '\uFFFD', next)).resolves.toBe(true);
  });
});

describe('staging and publication', () => {
  it('uses an exclusive pid/timestamp sibling with the original permissions for local writes', async () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const write = vi.spyOn(fsp, 'writeFile');
    const mode = fs.statSync(file).mode & 0o777;
    await expect(replace(file, original, next)).resolves.toBe(true);
    const temp = `${file}.${process.pid}.${now}.tmp`;
    expect(write).toHaveBeenCalledExactlyOnceWith(temp, next, { encoding: 'utf-8', flag: 'wx', mode });
    expect(fs.readFileSync(file, 'utf8')).toBe(next);
  });

  it('checks authority at each effect and restores mode only after authorizing the private draft', async () => {
    const events: string[] = [];
    const open = vi.spyOn(fsp, 'open');
    const write = vi.spyOn(fsp, 'writeFile');
    const staged = vi.spyOn(fs, 'openSync');
    const chmod = vi.spyOn(fs, 'fchmodSync');
    const close = vi.spyOn(fs, 'closeSync');
    const rename = vi.spyOn(fsp, 'rename');
    const mode = fs.statSync(file).mode & 0o777;
    const fence: InstructionReplacementPrecondition = {
      async prepare() {
        await Promise.resolve();
        events.push('prepared');
      },
      check(stage) {
        events.push(stage);
        expect(chmod).not.toHaveBeenCalled();
        expect(write).toHaveBeenCalledTimes(stage === 'temporary-write' ? 0 : 1);
      },
    };
    const authority = () => { events.push('authority'); };
    const current = () => { events.push('current'); return true; };
    await expect(withRemoteManagementAuthority(authority, () => replace(file, original, next, fence, undefined, current)))
      .resolves.toBe(true);

    expect(events).toEqual([
      'prepared', 'authority', 'current', 'temporary-write',
      'prepared', 'current', 'authority', 'current', 'replace', 'authority',
    ]);
    expect(open).toHaveBeenCalledExactlyOnceWith(file, fs.constants.O_RDONLY | safeFlags);
    const temp = String(write.mock.calls[0][0]);
    expect(temp.startsWith(file)).toBe(true);
    expect(temp.slice(file.length)).toMatch(/^\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/);
    expect(write).toHaveBeenCalledExactlyOnceWith(temp, next, { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
    expect(staged).toHaveBeenCalledExactlyOnceWith(temp, fs.constants.O_WRONLY | safeFlags);
    const fd = staged.mock.results[0].value;
    expect(chmod).toHaveBeenCalledExactlyOnceWith(fd, mode);
    expect(close).toHaveBeenCalledExactlyOnceWith(fd);
    expect(chmod).toHaveBeenCalledBefore(close);
    expect(close).toHaveBeenCalledBefore(rename);
    expect(rename).toHaveBeenCalledExactlyOnceWith(temp, file);
    expect(fs.readFileSync(file, 'utf8')).toBe(next);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(mode);
  });

  it.each(['type', 'link', 'dev', 'size', 'mtimeNs'] as const)('cleans up on original %s drift after staging', async field => {
    const before = fs.lstatSync(file, { bigint: true });
    const after = drift(fs.lstatSync(file, { bigint: true }), field);
    vi.spyOn(fsp, 'lstat').mockResolvedValueOnce(before).mockResolvedValueOnce(after);
    const fence = guard();
    await expect(replace(file, original, next, fence)).resolves.toBe(false);
    expect(fence.check).toHaveBeenCalledExactlyOnceWith('temporary-write');
    expect(fence.prepare).toHaveBeenCalledOnce();
    expectUnchanged();
  });

  it.each(['type', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const)('closes a draft with %s drift before authorization or chmod', async field => {
    const fstat = fs.fstatSync;
    const stat = vi.spyOn(fs, 'fstatSync').mockImplementationOnce(fd => drift(fstat(fd, { bigint: true }), field));
    const close = vi.spyOn(fs, 'closeSync');
    const chmod = vi.spyOn(fs, 'fchmodSync');
    const fence = guard();
    await expect(replace(file, original, next, fence)).rejects.toThrow('instructions_temp_changed');
    expect(fence.check).toHaveBeenCalledExactlyOnceWith('temporary-write');
    expect(chmod).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledExactlyOnceWith(stat.mock.calls[0][0]);
    expectUnchanged();
  });

  it.each([1, 2, 3])('stops when the source goes stale at check %i', async stop => {
    const fence = guard();
    let checks = 0;
    const write = vi.spyOn(fsp, 'writeFile');
    const staged = vi.spyOn(fs, 'openSync');
    await expect(replace(file, original, next, fence, undefined, () => ++checks !== stop)).rejects.toThrow('instructions_changed');
    expect(write).toHaveBeenCalledTimes(stop === 1 ? 0 : 1);
    expect(staged).toHaveBeenCalledTimes(stop === 3 ? 1 : 0);
    expect(fence.check.mock.calls).toEqual(stop === 1 ? [] : [['temporary-write']]);
    expectUnchanged();
  });

  it('removes a partially written draft without replacing the original', async () => {
    const failure = new Error('disk full');
    vi.spyOn(fsp, 'writeFile').mockImplementationOnce(async temp => {
      fs.writeFileSync(String(temp), 'partial');
      throw failure;
    });
    await expect(replace(file, original, next, guard())).rejects.toBe(failure);
    expectUnchanged();
  });

  it('requires remote authority before even an unguarded temporary write', async () => {
    const write = vi.spyOn(fsp, 'writeFile');
    const denied = new Error('revoked');
    const check = () => { throw denied; };
    await expect(withRemoteManagementAuthority(check, () => replace(file, original, next))).rejects.toBe(denied);
    expect(write).not.toHaveBeenCalled();
    expectUnchanged();
  });

  it('checks remote authority again between mode restoration and rename', async () => {
    const chmod = vi.spyOn(fs, 'fchmodSync');
    const rename = vi.spyOn(fsp, 'rename');
    const denied = new Error('revoked');
    const check = () => { if (chmod.mock.calls.length) throw denied; };
    await expect(withRemoteManagementAuthority(check, () => replace(file, original, next, guard()))).rejects.toBe(denied);
    expect(rename).not.toHaveBeenCalled();
    expectUnchanged();
  });

  it.each([true, false])('only cleans up a failed replacement under current parents (current=%s)', async current => {
    const failure = new Error('rename failed');
    const rename = vi.spyOn(fsp, 'rename').mockRejectedValueOnce(failure);
    const remove = vi.spyOn(fsp, 'rm');
    await expect(replace(file, original, next, guard(), () => current)).rejects.toBe(failure);
    const temp = String(rename.mock.calls[0][0]);
    if (current) expect(remove).toHaveBeenCalledExactlyOnceWith(temp, { force: true });
    else expect(remove).not.toHaveBeenCalled();
    expect(fs.existsSync(temp)).toBe(!current);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
  });

  it('reports the original refusal even if removing the draft fails', async () => {
    const fence = guard();
    const denied = new Error('denied');
    fence.check.mockImplementation(stage => { if (stage === 'replace') throw denied; });
    const remove = vi.spyOn(fsp, 'rm').mockRejectedValueOnce(new Error('busy'));
    await expect(replace(file, original, next, fence)).rejects.toBe(denied);
    expect(remove).toHaveBeenCalledOnce();
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
  });
});
