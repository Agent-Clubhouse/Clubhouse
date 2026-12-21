import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { retirementFileWitness } from '../services/project-import/retirement-witness';
import { replaceFile, type CommitPrecondition } from './atomic-file';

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
