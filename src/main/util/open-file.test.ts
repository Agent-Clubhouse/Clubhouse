import * as fs from 'node:fs';
import * as fsp from 'fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { readAt, withOpenFile, writeDurable, writeFenced } from './open-file';

// Keep real filesystem operations by default, with per-test observation and fault injection.
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    open: vi.fn(actual.open),
    writeFile: vi.fn(actual.writeFile),
    chmod: vi.fn(actual.chmod),
    rename: vi.fn(actual.rename),
    rm: vi.fn(actual.rm),
  };
});

let directory: string;
let file: string;
beforeEach(() => {
  directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'open-file-')));
  file = path.join(directory, 'target');
});
afterEach(() => {
  vi.restoreAllMocks();
  removeTestTempDirSync(directory);
});

describe('withOpenFile', () => {
  it('provides a live handle until work resolves, then closes it and returns the result', async () => {
    const result = { written: true };
    let opened: fsp.FileHandle;
    const returned = await withOpenFile(file, 'w+', async (handle) => {
      opened = handle;
      await handle.writeFile('data');
      expect((await handle.stat()).size).toBe(4);
      return result;
    });
    expect(returned).toBe(result);
    expect(opened.fd).toBe(-1);
  });

  it('closes the handle and preserves the original rejection', async () => {
    const failure = new Error('work failed');
    let opened: fsp.FileHandle;
    await expect(withOpenFile(file, 'w', async (handle) => {
      opened = handle;
      await handle.writeFile('partial');
      throw failure;
    })).rejects.toBe(failure);
    expect(opened.fd).toBe(-1);
  });
});

describe('readAt', () => {
  it('uses absolute, end-exclusive byte offsets and trims short reads at EOF', async () => {
    fs.writeFileSync(file, 'a猫bc');
    await withOpenFile(file, 'r', async (handle) => {
      expect(await readAt(handle, 1, 4)).toStrictEqual(Buffer.from('猫'));
      expect(await readAt(handle, 4, 20)).toStrictEqual(Buffer.from('bc'));
      expect(await readAt(handle, 6, 8)).toStrictEqual(Buffer.alloc(0));
      expect(await readAt(handle, 12, 15)).toStrictEqual(Buffer.alloc(0));
    });
  });

  it('returns empty buffers for empty and reversed ranges inside the file', async () => {
    fs.writeFileSync(file, 'abcdef');
    await withOpenFile(file, 'r', async (handle) => {
      expect(await readAt(handle, 2, 2)).toStrictEqual(Buffer.alloc(0));
      expect(await readAt(handle, 3, 1)).toStrictEqual(Buffer.alloc(0));
    });
  });
});

describe('writeFenced', () => {
  const data = new Uint8Array([0, 255, 17]);
  beforeEach(() => { fs.writeFileSync(file, 'original'); });

  function stagedPath() {
    expect(fsp.writeFile).toHaveBeenCalledOnce();
    return vi.mocked(fsp.writeFile).mock.calls[0][0];
  }

  function expectUnchanged() {
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
    expect(fs.readdirSync(directory)).toEqual(['target']);
  }

  it('checks both sides of staging and notifies only after the replacement is visible', async () => {
    const mode = 0o640;
    const beforeCommit = vi.fn(() => { expect(fs.readFileSync(file, 'utf8')).toBe('original'); });
    const onCommitted = vi.fn(() => { expect(fs.readFileSync(file)).toEqual(Buffer.from(data)); });
    await writeFenced(file, data, { beforeCommit, onCommitted }, mode);

    const temp = stagedPath();
    expect(path.dirname(String(temp))).toBe(directory);
    expect(path.basename(String(temp))).toMatch(/^target\.[\da-f-]+\.tmp$/);
    expect(fsp.writeFile).toHaveBeenCalledWith(temp, data, { mode });
    expect(fsp.chmod).toHaveBeenCalledExactlyOnceWith(temp, mode);
    expect(fsp.rename).toHaveBeenCalledExactlyOnceWith(temp, file);
    expect(beforeCommit).toHaveBeenCalledTimes(2);
    expect(onCommitted).toHaveBeenCalledTimes(1);
    const [first, second] = beforeCommit.mock.invocationCallOrder;
    const order = [
      first, ...vi.mocked(fsp.writeFile).mock.invocationCallOrder, ...vi.mocked(fsp.chmod).mock.invocationCallOrder,
      second, ...vi.mocked(fsp.rename).mock.invocationCallOrder, ...onCommitted.mock.invocationCallOrder,
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(fsp.rm).not.toHaveBeenCalled();
    expect(fs.readdirSync(directory)).toEqual(['target']);
  });

  it('supports omitted callbacks and skips chmod when no mode is supplied', async () => {
    await writeFenced(file, data);
    expect(fs.readFileSync(file)).toEqual(Buffer.from(data));
    const beforeCommit = vi.fn();
    await writeFenced(file, Buffer.from('next'), { beforeCommit });
    expect(beforeCommit).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(file, 'utf8')).toBe('next');
    expect(fsp.chmod).not.toHaveBeenCalled();
  });

  it('treats zero as an explicit mode and commits even when chmod is unavailable', async () => {
    // Observe the requested mode without making the real staging file unreadable.
    vi.mocked(fsp.writeFile).mockImplementationOnce((target, bytes) => fs.promises.writeFile(target, bytes));
    vi.mocked(fsp.chmod).mockRejectedValueOnce(new Error('unsupported'));
    await writeFenced(file, data, undefined, 0);
    const temp = stagedPath();
    expect(fsp.writeFile).toHaveBeenCalledWith(temp, data, { mode: 0 });
    expect(fsp.chmod).toHaveBeenCalledExactlyOnceWith(temp, 0);
    expect(fs.readFileSync(file)).toEqual(Buffer.from(data));
  });

  it('rejects before staging if the first fence fails', async () => {
    const failure = new Error('expired');
    const onCommitted = vi.fn();
    await expect(writeFenced(file, data, { beforeCommit: () => { throw failure; }, onCommitted })).rejects.toBe(failure);
    expect(fsp.writeFile).not.toHaveBeenCalled();
    expect(fsp.rename).not.toHaveBeenCalled();
    expect(onCommitted).not.toHaveBeenCalled();
    expectUnchanged();
  });

  it('cleans up a partial write without attempting the second fence or rename', async () => {
    const failure = new Error('disk full');
    vi.mocked(fsp.writeFile).mockImplementationOnce(async (target) => {
      await fs.promises.writeFile(target, data.subarray(0, 1));
      throw failure;
    });
    const beforeCommit = vi.fn();
    const onCommitted = vi.fn();
    await expect(writeFenced(file, data, { beforeCommit, onCommitted })).rejects.toBe(failure);
    expect(beforeCommit).toHaveBeenCalledOnce();
    expect(fsp.rename).not.toHaveBeenCalled();
    expect(onCommitted).not.toHaveBeenCalled();
    expectUnchanged();
  });

  function failAt(step: string, failure: Error) {
    const beforeCommit = vi.fn();
    if (step === 'second fence') {
      beforeCommit.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw failure; });
    } else {
      vi.mocked(fsp.rename).mockRejectedValueOnce(failure);
    }
    return { beforeCommit, onCommitted: vi.fn() };
  }

  it.each(['second fence', 'rename'])('removes the staged file on failure at the %s', async (step) => {
    const failure = new Error(step);
    const commit = failAt(step, failure);
    await expect(writeFenced(file, data, commit)).rejects.toBe(failure);
    expect(commit.beforeCommit).toHaveBeenCalledTimes(2);
    expect(fsp.rename).toHaveBeenCalledTimes(step === 'rename' ? 1 : 0);
    expect(fsp.rm).toHaveBeenCalledExactlyOnceWith(stagedPath(), { force: true });
    expect(commit.onCommitted).not.toHaveBeenCalled();
    expectUnchanged();
  });

  it.each(['second fence', 'rename'])('reports the original %s error even when cleanup fails', async (step) => {
    const failure = new Error(step);
    const commit = failAt(step, failure);
    vi.mocked(fsp.rm).mockRejectedValueOnce(new Error('cleanup denied'));
    await expect(writeFenced(file, data, commit)).rejects.toBe(failure);
    expect(fsp.rm).toHaveBeenCalledOnce();
    expect(commit.onCommitted).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
  });
});

describe('writeDurable', () => {
  it.each(['success', 'failure'])('writes UTF-8 before syncing and closes on sync %s', async (outcome) => {
    fs.writeFileSync(file, 'longer content that must be replaced');
    const text = 'café 猫 🚀';
    const failure = new Error('sync failed');
    let opened: fsp.FileHandle;
    const synced: Buffer[] = [];
    vi.mocked(fsp.open).mockImplementationOnce(async (...args) => {
      opened = await fs.promises.open(...args);
      const sync = opened.sync.bind(opened);
      vi.spyOn(opened, 'sync').mockImplementation(async () => {
        synced.push(fs.readFileSync(file));
        if (outcome === 'failure') throw failure;
        await sync();
      });
      return opened;
    });
    const writing = writeDurable(file, text);
    if (outcome === 'failure') await expect(writing).rejects.toBe(failure);
    else await writing;
    expect(synced).toStrictEqual([Buffer.from(text, 'utf8')]);
    expect(opened.fd).toBe(-1);
  });
});
