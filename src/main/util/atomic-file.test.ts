import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { retirementFileWitness } from '../services/project-import/retirement-witness';
import { replaceFile, _setRenameSleepForTesting, RENAME_RETRY_DELAYS_MS, type ReplaceFileOptions, type CommitPrecondition } from './atomic-file';

let directory: string;
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-file-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process, 'platform', platform);
  vi.useRealTimers();
  removeTestTempDirSync(directory);
});

/** Record completed durability operations, rather than only calls to them. */
function observeHandles(events: string[]): void {
  const open = fs.promises.open;
  vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    const sync = handle.sync.bind(handle);
    const close = handle.close.bind(handle);
    vi.spyOn(handle, 'sync').mockImplementation(async () => { await sync(); events.push('synced'); });
    vi.spyOn(handle, 'close').mockImplementation(async () => { await close(); events.push('closed'); });
    return handle;
  });
}

describe('durable replacement (#4401)', () => {
  it.each(['agents.json', 'agents.json.bak', 'projects.json'])('fsyncs %s before a failed unguarded rename and leaves no staging file', async (name) => {
    const file = path.join(directory, name);
    fs.writeFileSync(file, 'original', { mode: 0o640 });
    const events: string[] = [];
    observeHandles(events);
    const failure = Object.assign(new Error('rename refused'), { code: 'EIO' });
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      expect(path.basename(String(from))).toMatch(new RegExp(`^\\.${name.replace(/\./g, '\\.')}\\.tmp-\\d+-\\d+$`));
      expect(to).toBe(file);
      expect(events).toEqual(['synced', 'closed']);
      throw failure;
    });
    await expect(replaceFile(file, 'replacement', undefined)).rejects.toBe(failure);
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
    expect(fs.readdirSync(directory)).toEqual([name]);
  });

  it.each([false, true])('captures the staged witness once after close and rechecks it on Windows retry (tampered: %s)', async (tampered) => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const file = path.join(directory, 'projects.json');
    fs.writeFileSync(file, 'original');
    const events: string[] = [];
    observeHandles(events);
    let witness: ReturnType<typeof retirementFileWitness> | undefined;
    const staged = vi.fn((temp: string) => {
      expect(events).toEqual(['synced', 'closed']);
      witness = retirementFileWitness(temp, 1024);
      expect(witness.bytes.toString()).toBe('replacement');
      events.push('staged');
    });
    const check = vi.fn(() => { witness?.check(); });
    const precondition: CommitPrecondition = { prepare: async () => {}, staged, check };
    const rename = fs.promises.rename;
    let attempts = 0;
    let reached!: () => void;
    const firstAttempt = new Promise<void>((resolve) => { reached = resolve; });
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      attempts++;
      if (attempts === 1) {
        if (tampered) fs.writeFileSync(from, 'tampered');
        reached();
        throw Object.assign(new Error('held'), { code: 'EBUSY' });
      }
      await rename(from, to);
    });
    const saving = replaceFile(file, 'replacement', 0o600, precondition);
    const outcome = tampered ? expect(saving).rejects.toThrow('storage changed') : expect(saving).resolves.toBeUndefined();
    // Let the real filesystem reach the retry timer before advancing it.
    await firstAttempt;
    await vi.runAllTimersAsync();
    await outcome;
    expect(staged).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledTimes(3);
    expect(attempts).toBe(tampered ? 1 : 2);
    expect(fs.readFileSync(file, 'utf8')).toBe(tampered ? 'original' : 'replacement');
    expect(fs.readdirSync(directory)).toEqual(['projects.json']);
  });

  it('cleans up when the staged inspection refuses the candidate', async () => {
    const file = path.join(directory, 'projects.json');
    fs.writeFileSync(file, 'original');
    const rename = vi.spyOn(fs.promises, 'rename');
    await expect(replaceFile(file, 'replacement', 0o600, {
      prepare: async () => {}, check: () => {}, staged: () => { throw new Error('candidate refused'); },
    })).rejects.toThrow('candidate refused');
    expect(rename).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
    expect(fs.readdirSync(directory)).toEqual(['projects.json']);
  });
});


describe('caller-owned rename recovery', () => {
  it.each(['recovered', 'retain', undefined, 'reject'] as const)('handles %s without writing another candidate or losing the original error', async disposition => {
    const file = path.join(directory, 'state.json');
    fs.writeFileSync(file, 'original');
    const events: string[] = [];
    observeHandles(events);
    const failure = Object.assign(new Error('rename refused'), { code: 'ENOSPC' });
    const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValue(failure);
    const onRenamed = vi.fn(), atomicCommitted = vi.fn();
    const recovery = vi.fn<NonNullable<ReplaceFileOptions['onRenameError']>>(async (error, temp) => {
      expect(error).toBe(failure); expect(events).toEqual(['synced', 'closed']);
      expect(fs.readFileSync(temp, 'utf8')).toBe('replacement');
      if (disposition === 'reject') throw new Error('recovery callback failed');
      if (disposition === 'recovered') await fs.promises.copyFile(temp, file);
      return disposition;
    });
    const saving = replaceFile(file, 'replacement', 0o600, {
      prepare: async () => {}, check: () => {}, atomicCommitted,
    }, { onRenameError: recovery, onRenamed });
    if (disposition === 'recovered') await expect(saving).resolves.toBeUndefined();
    else await expect(saving).rejects.toBe(failure);
    const [temp] = rename.mock.calls[0];
    expect(recovery).toHaveBeenCalledExactlyOnceWith(failure, temp);
    expect(fs.promises.open).toHaveBeenCalledTimes(1);
    expect(onRenamed).not.toHaveBeenCalled(); expect(atomicCommitted).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe(disposition === 'recovered' ? 'replacement' : 'original');
    if (disposition === 'retain' || disposition === 'reject') expect(fs.readFileSync(temp, 'utf8')).toBe('replacement');
    else expect(fs.existsSync(temp)).toBe(false);
  });

  it('does not offer a candidate to recovery when staging or a post-rename observer fails', async () => {
    const file = path.join(directory, 'state.json');
    const recovery = vi.fn<NonNullable<ReplaceFileOptions['onRenameError']>>();
    await expect(replaceFile(file, 'replacement', 0o600, {
      prepare: async () => {}, check: () => {}, staged: () => { throw new Error('staged refused'); },
    }, { onRenameError: recovery })).rejects.toThrow('staged refused');
    expect(recovery).not.toHaveBeenCalled(); expect(fs.readdirSync(directory)).toEqual([]);
    await expect(replaceFile(file, 'replacement', 0o600, undefined, {
      onRenameError: recovery, onRenamed: () => { throw new Error('observer failed'); },
    })).rejects.toThrow('observer failed');
    expect(recovery).not.toHaveBeenCalled(); expect(fs.readFileSync(file, 'utf8')).toBe('replacement');
  });

  it('never offers recovery after authority retires during a native retry', async () => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const restore = _setRenameSleepForTesting(async () => {});
    try {
      const file = path.join(directory, 'state.json');
      let current = true;
      const rename = vi.spyOn(fs.promises, 'rename').mockImplementation(async () => {
        current = false; throw Object.assign(new Error('sharing violation'), { code: 'EBUSY' });
      });
      const recovery = vi.fn<NonNullable<ReplaceFileOptions['onRenameError']>>();
      await expect(replaceFile(file, 'replacement', 0o600, {
        prepare: async () => {}, check: () => { if (!current) throw new Error('retired'); },
      }, { onRenameError: recovery })).rejects.toThrow('retired');
      expect(rename).toHaveBeenCalledTimes(1); expect(recovery).not.toHaveBeenCalled();
      expect(fs.readdirSync(directory)).toEqual([]);
    } finally { restore(); }
  });

  it.each([false, true])('retries EEXIST only when the async caller opts in (opt in: %s)', async optIn => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const delays: number[] = [];
    const restore = _setRenameSleepForTesting(async ms => { delays.push(ms); });
    try {
      const file = path.join(directory, 'state.json');
      const nativeRename = fs.promises.rename;
      const failure = Object.assign(new Error('exists'), { code: 'EEXIST' });
      const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(failure).mockImplementation(nativeRename);
      const saving = replaceFile(file, 'replacement', 0o600, undefined, optIn ? { retryCodes: new Set(['EEXIST']) } : undefined);
      if (optIn) {
        await expect(saving).resolves.toBeUndefined();
        expect(rename).toHaveBeenCalledTimes(2); expect(delays).toEqual([RENAME_RETRY_DELAYS_MS[0]]);
      } else {
        await expect(saving).rejects.toBe(failure);
        expect(rename).toHaveBeenCalledTimes(1); expect(delays).toEqual([]);
        expect(fs.readdirSync(directory)).toEqual([]);
      }
    } finally { restore(); }
  });
});
