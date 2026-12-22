import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from 'electron';

vi.mock('node:fs/promises', async (original) => { const real = await original<typeof import('node:fs/promises')>(); return { ...real, default: real }; });
import { agentOwnedFile, isSafeAgentId } from './agent-owned-file';

const file = agentOwnedFile('note.json', 'test note', 64);
let root: string, due = false;
const folder = (id = 'agent-1') => path.join(root, 'agent-logs', 'chat', id), at = (id?: string) => path.join(folder(id), 'note.json');

beforeEach(() => {
  // The full name: Windows can give its temp folder as RUNNER~1, and the paths below are compared.
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-owned-file-')));
  vi.spyOn(app, 'getPath').mockReturnValue(root);
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); const missed = due; due = false; expect(missed, 'the planned change never happened').toBe(false); });

describe('a private file per agent', () => {
  it('writes, reads, replaces and removes, and leaves nothing else behind', async () => {
    expect(await file.read('agent-1')).toBeNull();
    await file.write('agent-1', 'one'); await file.write('agent-1', 'two');
    expect(await file.read('agent-1')).toBe('two'); expect(await file.read('agent-2')).toBeNull();
    expect(fs.readdirSync(folder())).toEqual(['note.json']);
    await file.remove('agent-1'); expect(fs.readdirSync(folder())).toEqual([]);
    await expect(file.remove('agent-1')).resolves.toBeUndefined();
  });

  it.runIf(process.platform !== 'win32')('is readable by this user only', async () => {
    await file.write('agent-1', 'one'); expect(fs.statSync(at()).mode & 0o777).toBe(0o600); expect(fs.statSync(folder()).mode & 0o777).toBe(0o700);
  });

  it('doesn\'t read a file over the limit, and removes it only when asked without a condition', async () => {
    await file.write('agent-1', 'x'.repeat(64)); expect(await file.read('agent-1')).toHaveLength(64);
    await file.write('agent-1', 'x'.repeat(65)); expect(await file.read('agent-1')).toBeNull();
    await file.remove('agent-1', () => true); expect(fs.existsSync(at())).toBe(true);
    await file.remove('agent-1'); expect(fs.existsSync(at())).toBe(false);
  });

  it('removes only what the caller recognizes', async () => {
    await file.write('agent-1', 'mine');
    await file.remove('agent-1', contents => contents === 'other'); expect(await file.read('agent-1')).toBe('mine');
    await file.remove('agent-1', () => { throw new Error('unreadable'); }); expect(await file.read('agent-1')).toBe('mine');
    await file.remove('agent-1', contents => contents === 'mine'); expect(await file.read('agent-1')).toBeNull();
  });

  it.each(['', '.', '..', 'a/b', 'a\\b', 'a\0b'])('refuses the agent id %j', async id => {
    expect(isSafeAgentId(id)).toBe(false); await expect(file.write(id, 'x')).rejects.toThrow('Unsafe agent ID');
    expect(await file.read(id)).toBeNull(); expect(fs.readdirSync(root)).toEqual([]);
  });

  it('keeps to its own data folder', async () => {
    const outside = path.join(root, 'data'); fs.mkdirSync(outside); fs.mkdirSync(path.join(root, 'elsewhere'));
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(outside, 'agent-logs'), 'junction');
    vi.mocked(app.getPath).mockReturnValue(outside);
    await expect(file.write('agent-1', 'x')).rejects.toThrow('unsafe parent directory'); expect(fs.readdirSync(path.join(root, 'elsewhere'))).toEqual([]);
  });

  it('leaves a second name for the same file alone', async () => {
    await file.write('agent-1', 'one'); const other = path.join(root, 'other'); fs.linkSync(at(), other);
    expect(await file.read('agent-1')).toBeNull(); await file.remove('agent-1'); await expect(file.write('agent-1', 'two')).rejects.toThrow('unsafe existing test note');
    expect(fs.readFileSync(other, 'utf8')).toBe('one'); expect(fs.existsSync(at())).toBe(true);
  });

  it('refuses a folder where the file should be', async () => {
    fs.mkdirSync(at(), { recursive: true }); expect(await file.read('agent-1')).toBeNull();
    await file.remove('agent-1'); await expect(file.write('agent-1', 'x')).rejects.toThrow('unsafe existing test note'); expect(fs.statSync(at()).isDirectory()).toBe(true);
  });

  it.runIf(process.platform !== 'win32')('refuses a named pipe, and does not wait on it', async () => {
    fs.mkdirSync(folder(), { recursive: true }); execFileSync('mkfifo', [at()]);
    expect(await file.read('agent-1')).toBeNull(); await file.remove('agent-1');
    await expect(file.write('agent-1', 'x')).rejects.toThrow('unsafe existing test note'); expect(fs.statSync(at()).isFIFO()).toBe(true);
  });

  /** Runs `change` just before the nth look at a path. */
  function before(target: () => string, nth: number, change: () => void) {
    const lstat = fsp.lstat; let seen = 0; due = true;
    vi.spyOn(fsp, 'lstat').mockImplementation((async (...args: Parameters<typeof lstat>) => { if (String(args[0]) === target() && ++seen === nth) { change(); due = false; } return lstat(...args); }) as typeof lstat);
  }
  // Windows doesn't rename a folder that holds an open file, so this can't happen there.
  const foldersMove = it.runIf(process.platform !== 'win32');
  const swap = () => { fs.renameSync(at(), `${at()}.old`); fs.writeFileSync(at(), 'swapped'); };

  it('doesn\'t trust a file that was swapped after it was opened', async () => {
    await file.write('agent-1', 'one'); before(at, 1, swap); expect(await file.read('agent-1')).toBeNull();
  });
  it('doesn\'t remove a file that was swapped after it was read', async () => {
    await file.write('agent-1', 'one'); before(at, 2, swap); await file.remove('agent-1', contents => contents === 'one'); expect(fs.readFileSync(at(), 'utf8')).toBe('swapped');
  });
  foldersMove('writes nothing into a folder that was swapped in', async () => {
    await file.write('agent-1', 'one');
    before(folder, 2, () => { fs.renameSync(folder(), `${folder()}-old`); fs.mkdirSync(folder()); });
    await expect(file.write('agent-1', 'two')).rejects.toThrow('changed during an agent file operation');
    expect(fs.readdirSync(folder())).toEqual([]); expect(fs.readFileSync(path.join(`${folder()}-old`, 'note.json'), 'utf8')).toBe('one');
  });
  foldersMove('neither trusts nor removes the same file once its folder was swapped', async () => {
    const move = () => { fs.renameSync(folder(), `${folder()}-old`); fs.mkdirSync(folder()); fs.renameSync(path.join(`${folder()}-old`, 'note.json'), at()); fs.rmdirSync(`${folder()}-old`); };
    await file.write('agent-1', 'one'); before(folder, 2, move); expect(await file.read('agent-1')).toBeNull(); vi.mocked(fsp.lstat).mockRestore();
    before(folder, 3, move); await file.remove('agent-1'); vi.mocked(fsp.lstat).mockRestore(); expect(await file.read('agent-1')).toBe('one');
  });
  it('clears away its temp file when it can\'t put it in place', async () => {
    vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('disk full')); await expect(file.write('agent-1', 'one')).rejects.toThrow('disk full'); expect(fs.readdirSync(folder())).toEqual([]);
  });
});
