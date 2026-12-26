import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import {
  captureInstructionParents,
  createInstructionsExclusively,
  InstructionCreationError,
} from './instruction-file-create';
import type { InstructionCreationPrecondition } from './types';

// Keep the real filesystem, with spyable exports for races and I/O failures.
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>() }));
vi.mock('fs/promises', async original => ({ ...await original<typeof import('fs/promises')>() }));

let sandbox: string;
let root: string;
let parent: string;
let file: string;
const body = '# Notes 🐦\n';

beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'instructions-')));
  root = path.join(sandbox, 'workspace');
  fs.mkdirSync(root);
  parent = path.join(root, '.github');
  file = path.join(parent, 'instructions.md');
});

afterEach(() => removeTestTempDirSync(sandbox));

function guard() {
  return {
    prepare: vi.fn<InstructionCreationPrecondition['prepare']>(async () => {}),
    check: vi.fn<InstructionCreationPrecondition['check']>(),
  };
}

function afterMkdir(effect: () => void) {
  const mkdir = fsp.mkdir;
  vi.spyOn(fsp, 'mkdir').mockImplementationOnce(async (...args) => {
    const created = await mkdir(...args);
    effect();
    return created;
  });
}

describe('instruction paths and parent identity', () => {
  it('refuses the root itself and paths outside it before preparation', async () => {
    const fence = guard();
    for (const target of [root, path.join(sandbox, 'outside.md')]) {
      expect(() => captureInstructionParents(root, target)).toThrow('instructions_path_changed');
      await expect(createInstructionsExclusively(root, target, body, fence)).rejects.toThrow('instructions_path_changed');
    }
    expect(fence.prepare).not.toHaveBeenCalled();
  });

  it.each(['file', 'link'])('refuses a %s in place of a parent before preparation', async kind => {
    if (kind === 'file') fs.writeFileSync(parent, 'keep');
    else fs.symlinkSync(fs.mkdtempSync(path.join(sandbox, 'other-')), parent, 'junction');
    const fence = guard();
    expect(() => captureInstructionParents(root, file)).toThrow('instructions_parent_changed');
    await expect(createInstructionsExclusively(root, file, body, fence)).rejects.toThrow('instructions_parent_changed');
    expect(fence.prepare).not.toHaveBeenCalled();
  });

  it('tracks parent identity independently of changes to the selected file', () => {
    fs.mkdirSync(parent);
    const current = captureInstructionParents(root, file);
    fs.writeFileSync(file, 'old');
    expect(current()).toBe(true);
    expect(captureInstructionParents(root, file).signature).toBe(current.signature);
    const moved = path.join(root, 'old');
    fs.renameSync(parent, moved);
    expect(current()).toBe(false);
    expect(captureInstructionParents(root, path.join(moved, 'instructions.md')).signature).not.toBe(current.signature);
    fs.mkdirSync(parent);
    expect(current()).toBe(false);
    expect(captureInstructionParents(root, file).signature).not.toBe(current.signature);
  });

  it('detects a redirected root even when the original directory still exists', async () => {
    const alias = path.join(sandbox, 'alias');
    const target = path.join(alias, 'instructions.md');
    fs.symlinkSync(root, alias, 'junction');
    const current = captureInstructionParents(alias, target);
    expect(current.signature).toBe(captureInstructionParents(root, path.join(root, 'instructions.md')).signature);
    const fence = guard();
    fence.prepare.mockImplementation(async () => {
      fs.unlinkSync(alias);
      fs.symlinkSync(fs.mkdtempSync(path.join(sandbox, 'other-')), alias, 'junction');
    });
    await expect(createInstructionsExclusively(alias, target, body, fence)).rejects.toThrow('instructions_root_changed');
    expect(current()).toBe(false);
    expect(fence.check).not.toHaveBeenCalled();
  });

  it('invalidates both guards if the same inode number is seen on a different device', async () => {
    fs.mkdirSync(parent);
    const current = captureInstructionParents(root, file);
    const fence = guard();
    fence.prepare.mockImplementation(async () => {
      const lstat = fs.lstatSync;
      vi.spyOn(fs, 'lstatSync').mockImplementation((target, options) => {
        const stat = lstat(target, options);
        if (target === parent && typeof stat.dev === 'bigint') stat.dev += 1n;
        return stat;
      });
    });
    await expect(createInstructionsExclusively(root, file, body, fence)).rejects.toThrow('instructions_parent_changed');
    expect(fence.check).not.toHaveBeenCalled();
    expect(current()).toBe(false);
    expect(captureInstructionParents(root, file).signature).not.toBe(current.signature);
  });
});

describe('exclusive instruction creation', () => {
  it('prepares and checks authority at each effect, creating nested directories and exact UTF-8 content', async () => {
    const target = path.join(parent, 'nested', 'instructions.md');
    const events: string[] = [];
    const write = vi.spyOn(fsp, 'writeFile');
    let writesAtNextMicrotask = 0;
    await createInstructionsExclusively(root, target, body, {
      async prepare() {
        await Promise.resolve();
        events.push('prepared');
      },
      check(stage) {
        events.push(stage);
        expect(fs.existsSync(parent)).toBe(stage === 'create');
        expect(fs.existsSync(target)).toBe(false);
        if (stage === 'create') queueMicrotask(() => { writesAtNextMicrotask = write.mock.calls.length; });
      },
    });
    expect(events).toEqual(['prepared', 'directory', 'create']);
    expect(writesAtNextMicrotask).toBe(1);
    expect(fs.readFileSync(target, 'utf8')).toBe(body);
  });

  it.each(['root', 'parent'])('rejects a replaced %s during preparation before directory authorization', async kind => {
    const directory = kind === 'root' ? root : parent;
    if (directory === parent) fs.mkdirSync(parent);
    const target = path.join(directory, 'instructions.md');
    const current = captureInstructionParents(root, target);
    const fence = guard();
    fence.prepare.mockImplementation(async () => {
      fs.renameSync(directory, path.join(sandbox, 'old'));
      fs.mkdirSync(directory);
    });
    await expect(createInstructionsExclusively(root, target, body, fence)).rejects.toThrow('instructions_parent_changed');
    expect(fence.check).not.toHaveBeenCalled();
    expect(current()).toBe(false);
    expect(fs.readdirSync(directory)).toEqual([]);
  });

  it('rejects a previously absent parent that becomes a file during preparation', async () => {
    const fence = guard();
    fence.prepare.mockImplementation(async () => fs.writeFileSync(parent, 'other'));
    await expect(createInstructionsExclusively(root, file, body, fence)).rejects.toThrow('instructions_parent_changed');
    expect(fence.check).not.toHaveBeenCalled();
    expect(fs.readFileSync(parent, 'utf8')).toBe('other');
  });

  it.each(['prepare', 'directory'])('makes no directories on refusal at %s', async stage => {
    const fence = guard();
    const denied = new Error('revoked');
    const refuse = () => { throw denied; };
    if (stage === 'prepare') fence.prepare.mockImplementation(refuse);
    else fence.check.mockImplementation(refuse);
    await expect(createInstructionsExclusively(root, file, body, fence)).rejects.toBe(denied);
    expect(fence.check.mock.calls).toEqual(stage === 'prepare' ? [] : [['directory']]);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('refuses an existing leaf before any effect', async () => {
    fs.mkdirSync(parent);
    fs.writeFileSync(file, 'keep');
    const fence = guard();
    await expect(createInstructionsExclusively(root, file, body, fence)).rejects.toMatchObject({
      name: 'InstructionsChangedError', message: 'instructions_changed',
    });
    expect(fence.check).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('keep');
  });

  it('leaves the mkdir outcome unknown when directory creation fails', async () => {
    vi.spyOn(fsp, 'mkdir').mockRejectedValueOnce(new Error('disk full'));
    const fence = guard();
    const result = createInstructionsExclusively(root, file, body, fence);
    await expect(result).rejects.toBeInstanceOf(InstructionCreationError);
    await expect(result).rejects.toMatchObject({
      code: 'instructions_directory_outcome_unknown', message: 'instructions_directory_outcome_unknown',
      directoryCreated: null, fileWritten: false,
    });
    expect(fence.check).toHaveBeenCalledExactlyOnceWith('directory');
  });

  it('distinguishes a new directory from an existing one when write authority is revoked', async () => {
    const fence = guard();
    const denied = new Error('instructions_changed');
    fence.check.mockImplementation(stage => { if (stage === 'create') throw denied; });
    await expect(createInstructionsExclusively(root, file, body, fence)).rejects.toMatchObject({
      code: 'instructions_directory_created_file_unwritten', directoryCreated: true, fileWritten: false,
    });
    await expect(createInstructionsExclusively(root, file, body, fence)).rejects.toBe(denied);
    expect(fs.readdirSync(parent)).toEqual([]);
  });

  it('detects a leaf created during mkdir before the write check', async () => {
    afterMkdir(() => fs.writeFileSync(file, 'other'));
    const fence = guard();
    await expect(createInstructionsExclusively(root, file, body, fence)).rejects.toMatchObject({
      code: 'instructions_changed', directoryCreated: true, fileWritten: false,
    });
    expect(fence.check).toHaveBeenCalledExactlyOnceWith('directory');
    expect(fs.readFileSync(file, 'utf8')).toBe('other');
  });

  it('does not proceed when a newly created directory disappears before the write check', async () => {
    afterMkdir(() => fs.renameSync(parent, path.join(root, 'moved')));
    const fence = guard();
    await expect(createInstructionsExclusively(root, file, body, fence)).rejects.toMatchObject({
      code: 'instructions_directory_created_file_unwritten', directoryCreated: true, fileWritten: false,
    });
    expect(fence.check).toHaveBeenCalledExactlyOnceWith('directory');
  });

  it('never overwrites a leaf that appears at the last check', async () => {
    fs.mkdirSync(parent);
    const fence = guard();
    fence.check.mockImplementation(stage => {
      if (stage === 'create') fs.writeFileSync(file, 'winner');
    });
    await expect(createInstructionsExclusively(root, file, body, fence)).rejects.toMatchObject({
      code: 'instructions_changed', directoryCreated: false, fileWritten: false,
    });
    expect(fs.readFileSync(file, 'utf8')).toBe('winner');
  });

  it('does not erase or retry a partially written file', async () => {
    const write = vi.spyOn(fsp, 'writeFile').mockImplementationOnce(async () => {
      fs.writeFileSync(file, 'partial');
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    });
    await expect(createInstructionsExclusively(root, file, body, guard())).rejects.toMatchObject({
      code: 'instructions_create_outcome_unknown', directoryCreated: true, fileWritten: null,
    });
    expect(write).toHaveBeenCalledOnce();
    expect(fs.readFileSync(file, 'utf8')).toBe('partial');
  });
});
