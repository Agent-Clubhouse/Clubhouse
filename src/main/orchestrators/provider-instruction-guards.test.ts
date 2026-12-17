/** Disposable files only; no provider CLI, process, socket or app startup. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
vi.mock('fs/promises', async original => {
  const actual = await original<typeof import('fs/promises')>();
  return { ...actual, mkdir: vi.fn(actual.mkdir), writeFile: vi.fn(actual.writeFile), rename: vi.fn(actual.rename) };
});
import { ClaudeCodeProvider } from './claude-code-provider';
import { CopilotCliProvider } from './copilot-cli-provider';
const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
let root: string;
const provider = new ClaudeCodeProvider();
beforeEach(async () => {
  vi.mocked(fs.mkdir).mockImplementation(actual.mkdir); vi.mocked(fs.writeFile).mockImplementation(actual.writeFile); vi.mocked(fs.rename).mockImplementation(actual.rename);
  vi.clearAllMocks(); root = await actual.realpath(await actual.mkdtemp(path.join(os.tmpdir(), 'instruction-native-')));
});
afterEach(async () => { await actual.rm(root, { recursive: true, force: true }); });
const guard = () => ({ prepare: vi.fn(async () => {}), check: vi.fn() });

it('replaces exact complete UTF8 including a BOM with two synchronous effect checks', async () => {
  await actual.writeFile(path.join(root, 'CLAUDE.md'), '\uFEFFold🙂\n');
  const fence = guard();
  expect(await provider.inspectInstructions(root)).toBe('\uFEFFold🙂\n');
  expect(await provider.replaceInstructionsIfUnchanged(root, '\uFEFFold🙂\n', '\uFEFFnew🙂\n', fence)).toBe(true);
  expect(fence.check.mock.calls).toEqual([['temporary-write'], ['replace']]);
  expect(await actual.readFile(path.join(root, 'CLAUDE.md'), 'utf8')).toBe('\uFEFFnew🙂\n');
  expect(await actual.readdir(root)).toEqual(['CLAUDE.md']);
});
it('refuses before temporary creation when original authority retires', async () => {
  await actual.writeFile(path.join(root, 'CLAUDE.md'), 'old');
  const fence = guard(); fence.check.mockImplementation(() => { throw new Error('retired'); });
  await expect(provider.replaceInstructionsIfUnchanged(root, 'old', 'new', fence)).rejects.toThrow('retired');
  expect(fs.writeFile).not.toHaveBeenCalled(); expect(fs.rename).not.toHaveBeenCalled();
  expect(await actual.readdir(root)).toEqual(['CLAUDE.md']);
});
it('refuses and cleans its temp before rename when authority retires after the temporary write', async () => {
  await actual.writeFile(path.join(root, 'CLAUDE.md'), 'old');
  const fence = guard(); fence.check.mockImplementation(stage => { if (stage === 'replace') throw new Error('retired'); });
  await expect(provider.replaceInstructionsIfUnchanged(root, 'old', 'new', fence)).rejects.toThrow('retired');
  expect(fs.writeFile).toHaveBeenCalledOnce(); expect(fs.rename).not.toHaveBeenCalled();
  expect(await actual.readFile(path.join(root, 'CLAUDE.md'), 'utf8')).toBe('old'); expect(await actual.readdir(root)).toEqual(['CLAUDE.md']);
});
it('pins original bytes and inode through the last preparation await', async () => {
  await actual.writeFile(path.join(root, 'CLAUDE.md'), 'old');
  const fence = guard(); let calls = 0;
  fence.prepare.mockImplementation(async () => {
    if (++calls === 2) { await actual.rename(path.join(root, 'CLAUDE.md'), path.join(root, 'retained')); await actual.writeFile(path.join(root, 'CLAUDE.md'), 'old'); }
  });
  await expect(provider.replaceInstructionsIfUnchanged(root, 'old', 'new', fence)).rejects.toThrow('instructions_changed');
  expect(fs.rename).not.toHaveBeenCalled(); expect(fence.check).toHaveBeenCalledExactlyOnceWith('temporary-write');
  expect(await actual.readFile(path.join(root, 'CLAUDE.md'), 'utf8')).toBe('old');
});
it('refuses a replaced ancestor and performs no cleanup in its replacement directory', async () => {
  const provider = new CopilotCliProvider(), parent = path.join(root, '.github');
  await actual.mkdir(parent); await actual.writeFile(path.join(parent, 'copilot-instructions.md'), 'old');
  const fence = guard(); let calls = 0;
  fence.prepare.mockImplementation(async () => {
    if (++calls === 2) { await actual.rename(parent, path.join(root, 'retained')); await actual.mkdir(parent); await actual.writeFile(path.join(parent, 'copilot-instructions.md'), 'replacement'); }
  });
  await expect(provider.replaceInstructionsIfUnchanged(root, 'old', 'new', fence)).rejects.toThrow('instructions_changed');
  expect(fs.rename).not.toHaveBeenCalled(); expect(await actual.readdir(parent)).toEqual(['copilot-instructions.md']);
  expect(await actual.readFile(path.join(parent, 'copilot-instructions.md'), 'utf8')).toBe('replacement');
  // The owned temp may remain in the moved original directory; never follow a retired ancestor to remove it.
  expect(await actual.readFile(path.join(root, 'retained', 'copilot-instructions.md'), 'utf8')).toBe('old');
  if (process.platform !== 'win32') {
    for (const name of await actual.readdir(path.join(root, 'retained'))) if (name.endsWith('.tmp')) expect((await actual.stat(path.join(root, 'retained', name))).mode & 0o777).toBe(0o600);
  }
});
it('strict inspection refuses malformed UTF8 rather than authorizing a lossy replacement', async () => {
  await actual.writeFile(path.join(root, 'CLAUDE.md'), Buffer.from([0xff, 0x61]));
  await expect(provider.inspectInstructions(root)).rejects.toThrow();
  await expect(provider.replaceInstructionsIfUnchanged(root, '\uFFFDa', 'new', guard())).rejects.toThrow();
  expect(fs.writeFile).not.toHaveBeenCalled();
});
it('preserves legacy two-argument creation and overwrite behavior', async () => {
  const provider = new CopilotCliProvider();
  await provider.writeInstructions(root, 'first'); await provider.writeInstructions(root, 'second');
  expect(await actual.readFile(path.join(root, '.github', 'copilot-instructions.md'), 'utf8')).toBe('second');
});
it('refuses before mkdir when local authority retires', async () => {
  const provider = new CopilotCliProvider(), fence = guard(); fence.check.mockImplementation(() => { throw new Error('retired'); });
  await expect(provider.writeInstructions(root, 'new', fence)).rejects.toThrow('retired');
  expect(fs.mkdir).not.toHaveBeenCalled(); expect(fs.writeFile).not.toHaveBeenCalled(); expect(await actual.readdir(root)).toEqual([]);
});
it('reports a created directory but an unwritten file after post-mkdir retirement', async () => {
  const provider = new CopilotCliProvider(), fence = guard();
  fence.check.mockImplementation(stage => { if (stage === 'create') throw new Error('retired'); });
  await expect(provider.writeInstructions(root, 'new', fence)).rejects.toMatchObject({ code: 'instructions_directory_created_file_unwritten', directoryCreated: true, fileWritten: false });
  expect(fs.writeFile).not.toHaveBeenCalled(); expect(await actual.readdir(path.join(root, '.github'))).toEqual([]);
});
it('refuses a leaf that appeared during mkdir without overwriting its bytes', async () => {
  const provider = new CopilotCliProvider();
  vi.mocked(fs.mkdir).mockImplementation((async (dir: string, options: never) => {
    const created = await actual.mkdir(dir, options); await actual.writeFile(path.join(String(dir), 'copilot-instructions.md'), 'appeared'); return created;
  }) as typeof fs.mkdir);
  await expect(provider.writeInstructions(root, 'never', guard())).rejects.toMatchObject({ code: 'instructions_changed', fileWritten: false });
  expect(fs.writeFile).not.toHaveBeenCalled(); expect(await actual.readFile(path.join(root, '.github', 'copilot-instructions.md'), 'utf8')).toBe('appeared');
});
it('does not treat a plain message-matching guard error after mkdir as instructions_changed', async () => {
  const provider = new CopilotCliProvider(), fence = guard();
  fence.check.mockImplementation(stage => { if (stage === 'create') throw new Error('instructions_changed'); });
  await expect(provider.writeInstructions(root, 'never', fence)).rejects.toMatchObject({
    code: 'instructions_directory_created_file_unwritten',
    directoryCreated: true,
    fileWritten: false,
  });
  expect(fs.writeFile).not.toHaveBeenCalled(); expect(await actual.readdir(path.join(root, '.github'))).toEqual([]);
});
it('uses exclusive creation to preserve a leaf appearing at the write call', async () => {
  vi.mocked(fs.writeFile).mockImplementation(async (file, data, options) => { await actual.writeFile(file, 'appeared'); return actual.writeFile(file, data, options); });
  await expect(provider.writeInstructions(root, 'never', guard())).rejects.toMatchObject({ code: 'instructions_changed', fileWritten: false });
  expect(await actual.readFile(path.join(root, 'CLAUDE.md'), 'utf8')).toBe('appeared');
});
it('keeps a partial exclusive write outcome unknown and never erases or retries it', async () => {
  vi.mocked(fs.writeFile).mockImplementation(async file => { await actual.writeFile(file, 'partial'); throw Object.assign(new Error('fixture disk failure'), { code: 'ENOSPC' }); });
  await expect(provider.writeInstructions(root, 'never', guard())).rejects.toMatchObject({ code: 'instructions_create_outcome_unknown', fileWritten: null });
  expect(fs.writeFile).toHaveBeenCalledOnce(); expect(await actual.readFile(path.join(root, 'CLAUDE.md'), 'utf8')).toBe('partial');
});

it('invokes rename in the same turn as the final synchronous authority check', async () => {
  await actual.writeFile(path.join(root, 'CLAUDE.md'), 'old');
  let alive = true, aliveAtRename = false;
  const fence = guard(); fence.check.mockImplementation(stage => { if (stage === 'replace') queueMicrotask(() => { alive = false; }); });
  vi.mocked(fs.rename).mockImplementation(async (from, to) => { aliveAtRename = alive; return actual.rename(from, to); });
  expect(await provider.replaceInstructionsIfUnchanged(root, 'old', 'new', fence)).toBe(true);
  expect(aliveAtRename).toBe(true); expect(alive).toBe(false);
});
it('invokes exclusive create in the same turn as the post-mkdir synchronous authority check', async () => {
  let alive = true, aliveAtWrite = false;
  const fence = guard(); fence.check.mockImplementation(stage => { if (stage === 'create') queueMicrotask(() => { alive = false; }); });
  vi.mocked(fs.writeFile).mockImplementation(async (file, data, options) => { aliveAtWrite = alive; return actual.writeFile(file, data, options); });
  await provider.writeInstructions(root, 'new', fence);
  expect(aliveAtWrite).toBe(true); expect(alive).toBe(false);
});

it('keeps guarded successful replacements at the original mode', async () => {
  if (process.platform === 'win32') return;
  await actual.writeFile(path.join(root, 'CLAUDE.md'), 'old', { mode: 0o640 });
  expect(await provider.replaceInstructionsIfUnchanged(root, 'old', 'new', guard())).toBe(true);
  expect((await actual.stat(path.join(root, 'CLAUDE.md'))).mode & 0o777).toBe(0o640);
});

import { withRemoteManagementAuthority } from '../services/remote-management-authority';
it('refuses an ordinary instruction write after directory preparation if remote authority ends', async () => {
  const selected = path.join(root, 'CLAUDE.md');
  await actual.writeFile(selected, 'original');
  let live = true;
  vi.mocked(fs.mkdir).mockImplementationOnce(async (...args) => { const result = await actual.mkdir(...args); live = false; return result; });
  await expect(withRemoteManagementAuthority(() => { if (!live) throw new Error('remote revoked'); },
    () => provider.writeInstructions(root, 'remote'))).rejects.toThrow('remote revoked');
  expect(await actual.readFile(selected, 'utf8')).toBe('original');
  expect(fs.writeFile).not.toHaveBeenCalled();
});
it('refuses instruction replacement after staging without changing the existing content checks', async () => {
  const selected = path.join(root, 'CLAUDE.md');
  await actual.writeFile(selected, 'original');
  let live = true;
  vi.mocked(fs.writeFile).mockImplementationOnce(async (...args) => { await actual.writeFile(...args); live = false; });
  await expect(withRemoteManagementAuthority(() => { if (!live) throw new Error('remote revoked'); },
    () => provider.replaceInstructionsIfUnchanged(root, 'original', 'remote'))).rejects.toThrow('remote revoked');
  expect(await actual.readFile(selected, 'utf8')).toBe('original');
  expect(fs.rename).not.toHaveBeenCalled();
});
